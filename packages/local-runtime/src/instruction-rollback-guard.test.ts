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
      return stat;
    }) as typeof real.lstatSync,
  };
});
afterEach(() => {
  checkedPaths = undefined;
  changedRevision = undefined;
  changedDirectory = undefined;
  onRevisionCheck = undefined;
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
const savedDirectory = (path: string) => ({
  ...directoryIdentity(path),
  birthtimeNs: String(statSync(path, { bigint: true }).birthtimeNs),
});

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
        const { birthtimeNs, ...directory } = savedDirectory(f.backup);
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
  },
);
