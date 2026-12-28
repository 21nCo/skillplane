import {
  chmodSync,
  existsSync,
  linkSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  statSync,
  writeFileSync,
} from "node:fs";
import type * as NodeFs from "node:fs";
import { basename, dirname, join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { directoryIdentity } from "./files.js";
import { requireValue, type InstructionRecord } from "./index.js";
import {
  approve,
  claudeInstructionFixtures,
  faultAt,
  managed,
  original,
  outsideState,
  publish,
  sha,
  swap,
  type Swap,
} from "./instruction-test-helpers.js";

let checkedPaths: string[] | undefined;
let changedRevision: string | undefined;
let changedDirectory: string | undefined;
let onRevisionCheck: ((path: string) => void) | undefined;
let onOpen: ((path: string) => void) | undefined;
let withoutBirthTimes = false;
vi.mock("node:fs", async (importOriginal) => {
  const real = await importOriginal<typeof NodeFs>();
  return {
    ...real,
    default: real,
    lstatSync: ((...args: Parameters<typeof real.lstatSync>) => {
      checkedPaths?.push(String(args[0]));
      if (args[1]?.throwIfNoEntry === false) onRevisionCheck?.(String(args[0]));
      const stat = real.lstatSync(...args);
      if (args[0] === changedRevision && stat && "ctimeNs" in stat)
        stat.ctimeNs += 1n;
      if (args[0] === changedDirectory && stat) stat.isDirectory = () => false;
      if (withoutBirthTimes && stat && "birthtimeNs" in stat) stat.birthtimeNs = 0n;
      return stat;
    }) as typeof real.lstatSync,
    statSync: ((...args: Parameters<typeof real.statSync>) => {
      const stat = real.statSync(...args);
      if (withoutBirthTimes && stat && "birthtimeNs" in stat) stat.birthtimeNs = 0n;
      return stat;
    }) as typeof real.statSync,
    openSync: (...args: Parameters<typeof real.openSync>) => {
      onOpen?.(String(args[0]));
      return real.openSync(...args);
    },
  };
});
afterEach(() => {
  checkedPaths = undefined;
  changedRevision = undefined;
  changedDirectory = undefined;
  onRevisionCheck = undefined;
  onOpen = undefined;
  withoutBirthTimes = false;
});

const create = claudeInstructionFixtures("skillplane-rollback-");
const v2 = "# Global agents\n\nPrefer small commits.\n";
const edited = "# Hand-edited instructions\n";
const kinds: Swap[] = ["symlink", "directory"];

function fixture() {
  const f = create();
  const outside = join(f.root, "outside");
  mkdirSync(outside, { mode: 0o700 });
  return { ...f, outside };
}
type Fixture = ReturnType<typeof fixture>;

async function updated(f: Fixture) {
  await publish(f.provider, await managed(f), v2);
  await f.runtime.sync(f.project);
  const [[, previous]] = f.store.entries<InstructionRecord>(
    `instruction-history:${f.id}:`,
  );
  return previous.generation;
}

const rollback = (f: Fixture, force = false) =>
  f.runtime.rollbackInstructions(f.id, force);
const uninstall = (f: Fixture, force = false) =>
  f.runtime.uninstallInstructions(f.id, force);
const refusal = (code: string) => expect.objectContaining({ code });
const fileState = (path: string) => ({
  bytes: readFileSync(path, "utf8"),
  mode: statSync(path).mode & 0o777,
});
const savedDirectory = (path: string) => {
  const { birthtimeNs } = statSync(path, { bigint: true });
  return {
    ...directoryIdentity(path),
    // Recorded only where the file system gives a birth time.
    ...(birthtimeNs > 0n && { birthtimeNs: String(birthtimeNs) }),
  };
};
/** A refusal whose message names the path it is about. */
const refusalAt = (code: string, path: string) =>
  expect.objectContaining({ code, message: expect.stringContaining(path) });

describe.skipIf(process.platform === "win32")(
  "guarded instruction rollback and backups",
  () => {
    it.each(["target", "kept version"])(
      "refuses a hard link at the %s",
      async (where) => {
        const f = fixture();
        const generation = await updated(f);
        const path = where === "target" ? f.claude : generation;
        const linked = join(f.outside, "linked");
        renameSync(path, linked);
        linkSync(linked, path);
        const targetBefore = fileState(f.claude);
        const linkedBefore = fileState(linked);

        expect(() => rollback(f, true)).toThrow(refusal("UNSAFE_FILE"));
        expect(fileState(f.claude)).toEqual(targetBefore);
        expect(fileState(linked)).toEqual(linkedBefore);
        expect(statSync(linked).nlink).toBe(2);
      },
    );

    it("checks both files after walking the directories before rename", async () => {
      const f = fixture();
      const generation = await updated(f);
      const paths: string[] = [];
      faultAt(f, "before-swap", () => {
        checkedPaths = paths;
      });
      f.runtime.rollbackInstructions(f.id);

      // The kept file check follows the target check. The later checks on the
      // committed write walk the directories again, without checking files.
      const lastKept = paths.lastIndexOf(generation);
      expect(paths.slice(lastKept - 2, lastKept + 1)).toEqual([
        dirname(generation),
        f.claude,
        generation,
      ]);
    });

    it.each(["target", "kept version"])(
      "refuses a changed revision of the %s while its inode still matches",
      async (where) => {
        const f = fixture();
        const generation = await updated(f);
        const before = fileState(f.claude);
        faultAt(f, "before-swap", () => {
          changedRevision = where === "target" ? f.claude : generation;
        });

        expect(() => rollback(f)).toThrow(refusal("PROJECTION_CHANGED"));
        expect(fileState(f.claude)).toEqual(before);
      },
    );

    it.each([false, true])(
      "preserves a target edited during the final kept-file check (force: %s)",
      async (force) => {
        const f = fixture();
        const generation = await updated(f);
        if (force) writeFileSync(f.claude, edited);
        const latestEdit = "# Edited during rollback\n";
        const { mode } = fileState(f.claude);
        faultAt(f, "before-swap", () => {
          onRevisionCheck = (path) => {
            if (path === generation) writeFileSync(f.claude, latestEdit);
          };
        });

        expect(() => rollback(f, force)).toThrow(refusal("PROJECTION_CHANGED"));
        expect(fileState(f.claude)).toEqual({ bytes: latestEdit, mode });
        expect(readFileSync(generation, "utf8")).toBe(original);
      },
    );

    for (const point of ["after-stage", "before-swap"] as const) {
      it.each(kinds)(
        `refuses a target directory replaced by a %s at ${point}`,
        async (kind) => {
          const f = fixture();
          const generation = await updated(f);
          const dir = dirname(f.claude);
          const targetBefore = fileState(f.claude);
          let swapped: ReturnType<typeof swap> | undefined;
          let replacement: ReturnType<typeof outsideState> | undefined;
          const resume = faultAt(f, point, () => {
            swapped = swap(f, dir, kind);
            writeFileSync(f.claude, v2, { mode: targetBefore.mode });
            replacement = outsideState({ outside: dir });
          });

          expect(() => rollback(f)).toThrow(refusal("SYMLINK_FORBIDDEN"));
          const checked = requireValue(swapped);
          expect(outsideState({ outside: dir })).toEqual(replacement);
          expect(fileState(join(checked.moved, basename(f.claude)))).toEqual(
            targetBefore,
          );
          checked.restore();
          resume();
          expect(rollback(f).record.generation).toBe(generation);
          expect(fileState(f.claude)).toEqual({
            bytes: original,
            mode: targetBefore.mode,
          });
        },
      );
    }

    it.each(kinds)(
      "refuses a kept directory replaced by a %s before rename",
      async (kind) => {
        const f = fixture();
        const generation = await updated(f);
        const target = fileState(f.claude);
        const kept = dirname(generation);
        let swapped: ReturnType<typeof swap> | undefined;
        const resume = faultAt(f, "before-swap", () => {
          swapped = swap(f, kept, kind);
          writeFileSync(generation, original);
        });

        expect(() => rollback(f)).toThrow(refusal("SYMLINK_FORBIDDEN"));
        expect(fileState(f.claude)).toEqual(target);
        requireValue(swapped).restore();
        resume();
        expect(rollback(f).record.generation).toBe(generation);
      },
    );

    it("records both directory identities in the rollback journal", async () => {
      const f = fixture();
      const generation = await updated(f);
      faultAt(f, "after-rename", () => {
        throw new Error("process stopped");
      });

      expect(() => rollback(f)).toThrow("process stopped");
      expect(f.store.entries("instruction-guarded-journal:")).toEqual([
        [
          expect.any(String),
          expect.objectContaining({
            directory: directoryIdentity(dirname(f.claude)),
            generationDirectory: directoryIdentity(dirname(generation)),
          }),
        ],
      ]);
      expect(f.runtime.projections.recover()).toContain(f.id);
      expect(readFileSync(f.claude, "utf8")).toBe(original);
    });

    it.each(["target", "kept version"])(
      "refuses the %s replaced by an identical file before rename",
      async (where) => {
        const f = fixture();
        const generation = await updated(f);
        const path = where === "target" ? f.claude : generation;
        const { bytes, mode } = fileState(path);
        const before = fileState(f.claude);
        faultAt(f, "before-swap", () => {
          renameSync(path, `${path}.moved`);
          writeFileSync(path, bytes, { mode });
        });

        expect(() => rollback(f)).toThrow(refusal("PROJECTION_CHANGED"));
        expect(fileState(f.claude)).toEqual(before);
        expect(fileState(path)).toEqual({ bytes, mode });
      },
    );

    for (const [name, run] of [
      ["rollback", rollback],
      ["uninstall", uninstall],
    ] as const) {
      for (const directory of ["target", "backup"]) {
        it.each(kinds)(
          `refuses ${name} --force when the ${directory} directory becomes a %s`,
          async (kind) => {
            const f = fixture();
            await updated(f);
            writeFileSync(f.claude, edited);
            const before = fileState(f.claude);
            const parent = dirname(f.claude);
            const dir = directory === "target" ? parent : f.backup;
            let swapped: ReturnType<typeof swap> | undefined;
            const resume = faultAt(f, "before-backup", () => {
              swapped = swap(f, dir, kind);
            });

            expect(() => run(f, true)).toThrow(refusal("SYMLINK_FORBIDDEN"));
            expect(readdirSync(dir)).toEqual([]);
            const checked = requireValue(swapped);
            const stillThere =
              dir === parent ? join(checked.moved, basename(f.claude)) : f.claude;
            expect(fileState(stillThere)).toEqual(before);
            checked.restore();
            resume();
            const backup = requireValue(run(f, true).backup);
            expect(backup.directory).toEqual(savedDirectory(f.backup));
            expect(readFileSync(backup.path, "utf8")).toBe(edited);
          },
        );
      }
    }

    for (const point of ["after-rename", "before-recover-sync"] as const) {
      it.each(kinds)(
        `keeps both copies when the backup directory becomes a %s at ${point}`,
        async (kind) => {
          const f = fixture();
          await updated(f);
          const saved = requireValue(
            f.runtime.projections.instructions.adoption(f.id),
          ).original;
          let swapped: ReturnType<typeof swap> | undefined;
          const replace = () => {
            swapped = swap(f, f.backup, kind);
            writeFileSync(saved.path, "replacement copy");
          };
          if (point === "after-rename") {
            faultAt(f, point, replace);
            expect(uninstall(f).restored).toEqual(saved);
          } else {
            faultAt(f, "after-rename", () => {
              throw new Error("process stopped");
            });
            expect(() => uninstall(f)).toThrow("process stopped");
            faultAt(f, point, replace);
            expect(f.runtime.projections.recover()).toContain(f.id);
          }

          expect(fileState(f.claude)).toEqual({ bytes: original, mode: saved.mode });
          expect(readFileSync(saved.path, "utf8")).toBe("replacement copy");
          const moved = requireValue(swapped).moved;
          expect(readFileSync(join(moved, basename(saved.path)), "utf8")).toBe(
            original,
          );
          expect(f.runtime.projections.instructions.adoption(f.id)).toBeUndefined();
        },
      );
    }

    it("keeps a legacy backup without a directory identity", async () => {
      const f = fixture();
      await updated(f);
      const adoption = requireValue(f.runtime.projections.instructions.adoption(f.id));
      delete adoption.original.directory;
      f.store.set(`instruction-adoption:${f.id}`, adoption);

      expect(uninstall(f).restored).toEqual(adoption.original);
      expect(readFileSync(adoption.original.path, "utf8")).toBe(original);
    });

    it.each(["unrecorded", "different"])(
      "keeps the copy when the device and inode match but the birth time is %s",
      async (kind) => {
        const f = fixture();
        await f.runtime.adoptInstructions(f.project, f.claude);
        const adoption = requireValue(f.runtime.projections.instructions.adoption(f.id));
        const { birthtimeNs = "1", ...directory } = savedDirectory(f.backup);
        adoption.original.directory = kind === "unrecorded"
          ? directory
          : { ...directory, birthtimeNs: String(BigInt(birthtimeNs) - 1n) };
        f.store.set(`instruction-adoption:${f.id}`, adoption);

        expect(uninstall(f).restored).toEqual(adoption.original);
        expect(readFileSync(adoption.original.path, "utf8")).toBe(original);
        expect(f.runtime.projections.instructions.adoption(f.id)).toBeUndefined();
      },
    );

    it.each(["unrecorded", "different"])(
      "keeps the copy when the directory matches but the file revision is %s",
      async (kind) => {
        const f = fixture();
        await f.runtime.adoptInstructions(f.project, f.claude);
        const adoption = requireValue(f.runtime.projections.instructions.adoption(f.id));
        const saved = requireValue(adoption.original.file);
        if (kind === "unrecorded") delete adoption.original.file;
        else saved.ctimeNs = String(BigInt(saved.ctimeNs) - 1n);
        f.store.set(`instruction-adoption:${f.id}`, adoption);

        expect(uninstall(f).restored).toEqual(adoption.original);
        expect(readFileSync(adoption.original.path, "utf8")).toBe(original);
        expect(f.runtime.projections.instructions.adoption(f.id)).toBeUndefined();
      },
    );

    it("keeps a replacement copy when a draftless adoption is discarded", () => {
      const f = fixture();
      const instructions = f.runtime.projections.instructions;
      const { adoption } = instructions.adopt({
        path: f.claude,
        project: f.project,
        artifact: "global-agents",
        validated: sha(original),
      });
      const { path } = adoption.original;
      const { moved } = swap(f, f.backup, "directory");
      writeFileSync(path, "replacement copy");

      instructions.discardAdoption(adoption);
      expect(instructions.adoption(f.id)).toBeUndefined();
      expect(readFileSync(path, "utf8")).toBe("replacement copy");
      expect(readFileSync(join(moved, basename(path)), "utf8")).toBe(original);
    });

    it("keeps the saved copy if its directory changes during the last file check", () => {
      const f = fixture();
      const instructions = f.runtime.projections.instructions;
      const { adoption } = instructions.adopt({
        path: f.claude,
        project: f.project,
        artifact: "global-agents",
        validated: sha(original),
      });
      const { path } = adoption.original;
      onRevisionCheck = (checked) => {
        // The copy still resolves, but a directory check now refuses its path.
        if (checked === path) changedDirectory = dirname(path);
      };

      instructions.discardAdoption(adoption);
      expect(instructions.adoption(f.id)).toBeUndefined();
      expect(readFileSync(path, "utf8")).toBe(original);
    });

    it.each(["replaced", "unrecorded"])(
      "refreshes a %s backup directory on a repeated adoption",
      async (kind) => {
        const f = fixture();
        await f.runtime.adoptInstructions(f.project, f.claude);
        const previous = requireValue(
          f.runtime.projections.instructions.adoption(f.id),
        );
        if (kind === "replaced") {
          // Keep the directory inode occupied while its replacement is created.
          renameSync(f.backup, `${f.backup}.moved`);
        } else {
          delete previous.original.directory;
          f.store.set(`instruction-adoption:${f.id}`, previous);
        }
        chmodSync(f.claude, 0o600);

        await f.runtime.adoptInstructions(f.project, f.claude);
        const directory = savedDirectory(f.backup);
        expect(previous.original.directory).not.toEqual(directory);
        const refreshed = {
          ...previous,
          original: {
            ...previous.original,
            directory,
            file: expect.objectContaining({
              ctimeNs: String(statSync(previous.original.path, { bigint: true }).ctimeNs),
            }),
          },
        };
        expect(f.runtime.projections.instructions.adoption(f.id)).toEqual(refreshed);
        expect(readFileSync(refreshed.original.path, "utf8")).toBe(original);

        await f.runtime.adoptInstructions(f.project, f.claude);
        expect(f.runtime.projections.instructions.adoption(f.id)).toEqual(refreshed);
        expect(uninstall(f).restored).toEqual(refreshed.original);
        expect(fileState(f.claude)).toEqual({
          bytes: original,
          mode: previous.original.mode,
        });
        expect(existsSync(refreshed.original.path)).toBe(false);
      },
    );

    const changes: Record<string, (path: string) => void> = {
      missing: (path) => {
        renameSync(path, `${path}.moved`);
      },
      edited: (path) => {
        writeFileSync(path, "changed by someone else\n");
      },
      "replaced by an identical file": (path) => {
        const { bytes, mode } = fileState(path);
        renameSync(path, `${path}.moved`);
        writeFileSync(path, bytes, { mode });
      },
    };
    const allFiles = (dir: string) =>
      Object.fromEntries(
        readdirSync(dir).map((name) => [name, fileState(join(dir, name))]),
      );

    for (const [name, point, run] of [
      ["rollback", "before-swap", rollback],
      ["uninstall", "before-swap", uninstall],
      ["uninstall without an original", "before-unlink", uninstall],
    ] as const) {
      const forced = async () => {
        const f = fixture();
        await updated(f);
        if (point === "before-unlink") f.store.delete(`instruction-adoption:${f.id}`);
        writeFileSync(f.claude, edited);
        return { f, saved: join(f.backup, sha(edited).slice(7)) };
      };

      it.each(Object.keys(changes))(
        `stops a forced ${name} when the saved copy is %s before ${point}`,
        async (change) => {
          const { f, saved } = await forced();
          const before = fileState(f.claude);
          let found: ReturnType<typeof allFiles> | undefined;
          const resume = faultAt(f, point, () => {
            changes[change](saved);
            found = allFiles(f.backup);
          });

          expect(() => run(f, true)).toThrow(refusalAt("PROJECTION_CHANGED", saved));
          expect(fileState(f.claude)).toEqual(before);
          expect(allFiles(f.backup)).toEqual(requireValue(found));
          resume();
          const backup = requireValue(run(f, true).backup);
          expect(readFileSync(backup.path, "utf8")).toBe(edited);
          // A finished uninstall removes only its own copy of the original.
          const own = sha(original).slice(7);
          const kept = Object.fromEntries(
            Object.entries(requireValue(found)).filter(([file]) => file !== own),
          );
          expect(allFiles(f.backup)).toMatchObject(kept);
        },
      );

      it.each(kinds)(
        `stops a forced ${name} when the copy's folder becomes a %s before ${point}`,
        async (kind) => {
          const { f, saved } = await forced();
          const before = fileState(f.claude);
          let swapped: ReturnType<typeof swap> | undefined;
          faultAt(f, point, () => {
            swapped = swap(f, f.backup, kind);
            writeFileSync(saved, edited);
          });

          expect(() => run(f, true)).toThrow(refusalAt("SYMLINK_FORBIDDEN", f.backup));
          expect(fileState(f.claude)).toEqual(before);
          expect(readFileSync(saved, "utf8")).toBe(edited);
          const { moved } = requireValue(swapped);
          expect(readFileSync(join(moved, basename(saved)), "utf8")).toBe(edited);
        },
      );
    }

    for (const command of ["rollback", "sync"])
      it.each(Object.keys(changes))(
        `stops a ${command} when the prepared file is %s before the rename`,
        async (change) => {
          const f = fixture();
          const skillId = await managed(f);
          await publish(f.provider, skillId, v2);
          if (command === "rollback") await f.runtime.sync(f.project);
          const run = async () => {
            if (command === "rollback") rollback(f);
            else await f.runtime.sync(f.project);
          };
          const parent = dirname(f.claude);
          const prepared = () =>
            readdirSync(parent).filter((name) =>
              name.startsWith(".skillplane-instructions-"),
            );
          const before = fileState(f.claude);
          let temp = "";
          let found: Record<string, unknown> = {};
          const states = () =>
            Object.fromEntries(prepared().map((n) => [n, fileState(join(parent, n))]));
          const resume = faultAt(f, "before-swap", () => {
            temp = join(parent, prepared()[0]);
            changes[change](temp);
            found = states();
          });

          const refused: unknown = await run().catch((error: unknown) => error);
          expect(temp).not.toBe("");
          expect(refused).toEqual(refusalAt("PROJECTION_CHANGED", temp));
          expect(fileState(f.claude)).toEqual(before);
          expect(states()).toEqual(found);
          resume();
          f.runtime.projections.recover();
          await run();
          expect(readFileSync(f.claude, "utf8")).toBe(
            command === "rollback" ? original : v2,
          );
          expect(states()).toEqual(found);
        },
      );

    it.each([
      ["rollback", "after-stage"],
      ["sync", "after-stage"],
      ["uninstall", "before-swap"],
    ] as const)(
      "%s keeps the file it finds in place of the prepared one at %s",
      async (command, point) => {
        const f = fixture();
        const skillId = await managed(f);
        await publish(f.provider, skillId, v2);
        if (command !== "sync") await f.runtime.sync(f.project);
        const run = async () => {
          if (command === "sync") await f.runtime.sync(f.project);
          else (command === "rollback" ? rollback : uninstall)(f);
        };
        const parent = dirname(f.claude);
        const before = fileState(f.claude);
        const foreign = "someone else's file\n";
        let temp = "";
        const resume = faultAt(f, point, () => {
          const [name] = readdirSync(parent).filter((entry) =>
            entry.startsWith(".skillplane-instructions-"),
          );
          temp = join(parent, name);
          changes.missing(temp);
          writeFileSync(temp, foreign);
        });

        const refused: unknown = await run().catch((error: unknown) => error);
        expect(temp).not.toBe("");
        expect(existsSync(temp)).toBe(true);
        expect(refused).toEqual(refusalAt("PROJECTION_CHANGED", temp));
        expect(fileState(f.claude)).toEqual(before);
        for (const prefix of ["guarded-journal:", "guarded-cleanup:", "uninstall:"])
          expect(f.store.entries(`instruction-${prefix}`)).toEqual([]);

        // Neither recovery nor the next run removes it.
        resume();
        f.runtime.projections.recover();
        await run();
        expect(readFileSync(f.claude, "utf8")).toBe(command === "sync" ? v2 : original);
        expect(readFileSync(temp, "utf8")).toBe(foreign);
      },
    );

    it("keeps an identical file beside the edited copy through the uninstall", async () => {
      const f = fixture();
      await f.runtime.adoptInstructions(f.project, f.claude);
      const path = join(f.backup, sha(original).slice(7));
      writeFileSync(path, "edited copy\n");
      writeFileSync(`${path}-1`, original);

      await f.runtime.adoptInstructions(f.project, f.claude);
      uninstall(f);
      expect(existsSync(`${path}-1`)).toBe(true);
      expect(readFileSync(`${path}-1`, "utf8")).toBe(original);
      expect(readFileSync(path, "utf8")).toBe("edited copy\n");
    });

    it("never takes a file that already stands beside the edited copy as its own", async () => {
      const f = fixture();
      await f.runtime.adoptInstructions(f.project, f.claude);
      const adoption = () =>
        requireValue(f.runtime.projections.instructions.adoption(f.id)).original;
      const { path } = adoption();
      writeFileSync(path, "edited copy\n");
      writeFileSync(`${path}-1`, original);
      mkdirSync(`${path}-2`);
      linkSync(`${path}-1`, `${path}-3`);

      await f.runtime.adoptInstructions(f.project, f.claude);
      expect(adoption().path).toBe(`${path}-4`);
      // The recorded name counts only while it still holds the recorded file.
      changes["replaced by an identical file"](`${path}-4`);
      await f.runtime.adoptInstructions(f.project, f.claude);
      expect(adoption().path).toBe(`${path}-5`);

      const own = adoption().directory?.birthtimeNs !== undefined;
      uninstall(f);
      expect(readFileSync(f.claude, "utf8")).toBe(original);
      expect(existsSync(`${path}-5`)).toBe(!own);
      expect(readFileSync(path, "utf8")).toBe("edited copy\n");
      for (const n of ["-1", "-3", "-4", "-4.moved"])
        expect(readFileSync(`${path}${n}`, "utf8")).toBe(original);
      expect(statSync(`${path}-2`).isDirectory()).toBe(true);
    });

    it("refuses a saved copy replaced by an identical file while its folders are synced", () => {
      const f = fixture();
      const saved = join(f.backup, sha(original).slice(7));
      // Only the sync of the whole folder chain opens this folder.
      onOpen = (path) => {
        if (path !== f.generations) return;
        onOpen = undefined;
        changes["replaced by an identical file"](saved);
      };

      expect(() =>
        f.runtime.projections.instructions.adopt({
          path: f.claude,
          project: f.project,
          artifact: "global-agents",
          validated: sha(original),
        }),
      ).toThrow(refusalAt("PROJECTION_CHANGED", saved));
      expect(f.runtime.projections.instructions.adoption(f.id)).toBeUndefined();
      expect(readFileSync(saved, "utf8")).toBe(original);
      expect(readFileSync(`${saved}.moved`, "utf8")).toBe(original);
    });

    it("keeps an edited copy and records a new one beside it on a repeated adoption", async () => {
      const f = fixture();
      const { draft } = await f.runtime.adoptInstructions(f.project, f.claude);
      const adoption = () =>
        requireValue(f.runtime.projections.instructions.adoption(f.id));
      const first = adoption();
      const mine = "my notes in the saved copy\n";
      writeFileSync(first.original.path, mine);

      await f.runtime.adoptInstructions(f.project, f.claude);
      const second = adoption();
      const free = `${first.original.path}-1`;
      expect(second.original).toEqual({
        ...first.original,
        path: free,
        file: expect.objectContaining({
          ino: String(statSync(free, { bigint: true }).ino),
        }),
      });
      expect(readFileSync(first.original.path, "utf8")).toBe(mine);
      expect(readFileSync(free, "utf8")).toBe(original);
      await f.runtime.adoptInstructions(f.project, f.claude);
      expect(adoption()).toEqual(second);

      // A lost copy is written again under the name the record gives.
      renameSync(free, join(f.outside, "lost"));
      await f.runtime.adoptInstructions(f.project, f.claude);
      expect(adoption().original.path).toBe(free);
      expect(readFileSync(free, "utf8")).toBe(original);

      const { skill, versionId } = requireValue(draft);
      await approve(f.provider, skill.id, versionId);
      await f.runtime.sync(f.project);
      await publish(f.provider, skill.id, v2);
      await f.runtime.sync(f.project);
      expect(readFileSync(f.claude, "utf8")).toBe(v2);
      uninstall(f);
      expect(fileState(f.claude)).toEqual({
        bytes: original,
        mode: first.original.mode,
      });
      expect(readFileSync(first.original.path, "utf8")).toBe(mine);
      // Without a birth time the copy cannot be proven to be Skillplane's own.
      expect(existsSync(free)).toBe(
        second.original.directory?.birthtimeNs === undefined,
      );
    });

    it("saves a forced copy on a file system without birth times", async () => {
      withoutBirthTimes = true;
      const f = fixture();
      await updated(f);
      writeFileSync(f.claude, edited);

      const backup = requireValue(rollback(f, true).backup);
      expect(backup.directory).toEqual(directoryIdentity(f.backup));
      expect(savedDirectory(f.backup)).toEqual(backup.directory);
      expect(readFileSync(backup.path, "utf8")).toBe(edited);
    });
  },
);
