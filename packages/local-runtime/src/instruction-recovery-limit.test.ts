import {
  existsSync,
  linkSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import type * as NodeFs from "node:fs";
import { basename, dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { directoryIdentity } from "./files.js";
import type * as Files from "./files.js";
import { requireValue, type InstructionRecord, type ProjectionFault } from "./index.js";
import {
  claudeInstructionFixtures,
  created,
  faultAt,
  managed,
  original,
  outsideState,
  publish,
  sha,
  swap,
} from "./instruction-test-helpers.js";

// A command stops half-way and the directory it recorded is moved away. The
// links are POSIX here; Windows targets are out of scope.
const posix = process.platform !== "win32";
const v2 = "# Global agents\n\nPrefer small commits.\n";
const v3 = "# Global agents\n\nPrefer smaller commits.\n";
const mine = "# Someone else's file\n";
const HOUR = 60 * 60 * 1000;

const hooks = vi.hoisted(() => ({
  beforeDirectorySync: undefined as ((path: string) => void) | undefined,
  directorySynced: undefined as ((path: string) => void) | undefined,
  hashed: undefined as (() => void) | undefined,
  identified: undefined as
    ((path: string, expected: Files.DirectoryIdentity | undefined) => void) | undefined,
  checkingRevision: undefined as ((path: string) => void) | undefined,
  beforeStat: undefined as
    | ((path: string, options: Parameters<typeof NodeFs.lstatSync>[1]) => void)
    | undefined,
  beforeOpen: undefined as ((path: string) => void) | undefined,
}));
vi.mock("node:fs", async (importOriginal) => {
  const fs = await importOriginal<typeof NodeFs>();
  const lstatSync = ((...args: Parameters<typeof fs.lstatSync>) => {
    hooks.beforeStat?.(String(args[0]), args[1]);
    if (args[1]?.throwIfNoEntry === false) hooks.checkingRevision?.(String(args[0]));
    return fs.lstatSync(...args);
  }) as typeof fs.lstatSync;
  const openSync: typeof fs.openSync = (path, flags, mode) => {
    hooks.beforeOpen?.(String(path));
    return fs.openSync(path, flags, mode);
  };
  return { ...fs, lstatSync, openSync };
});
vi.mock("./files.js", async (importOriginal) => {
  const files = await importOriginal<typeof Files>();
  const syncDirectory: typeof files.syncDirectory = (path) => {
    hooks.beforeDirectorySync?.(path);
    files.syncDirectory(path);
    hooks.directorySynced?.(path);
  };
  // Bytes are hashed right after they were read from the open file.
  const hash: typeof files.hash = (value) => {
    const digest = files.hash(value);
    hooks.hashed?.();
    return digest;
  };
  const directoryIdentity: typeof files.directoryIdentity = (path, expected) => {
    const found = files.directoryIdentity(path, expected);
    hooks.identified?.(path, expected);
    return found;
  };
  return { ...files, syncDirectory, hash, directoryIdentity };
});

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
});
afterEach(() => {
  vi.useRealTimers();
  hooks.beforeDirectorySync = undefined;
  hooks.directorySynced = undefined;
  hooks.hashed = undefined;
  hooks.identified = undefined;
  hooks.checkingRevision = undefined;
  hooks.beforeStat = undefined;
  hooks.beforeOpen = undefined;
});
const pass = (ms: number) => vi.setSystemTime(Date.now() + ms);
const deadlines = [
  { when: "before", age: 24 * HOUR, left: 1 },
  { when: "after", age: 24 * HOUR + 1, left: 0 },
];

const create = claudeInstructionFixtures("skillplane-recovery-limit-");
function fixture() {
  const f = create();
  const outside = join(f.root, "outside");
  mkdirSync(outside, { mode: 0o700 });
  writeFileSync(join(outside, "sentinel"), "sentinel: not Skillplane's file\n");
  return { ...f, outside, dir: dirname(f.claude), moved: `${dirname(f.claude)}.moved` };
}
type Fixture = ReturnType<typeof fixture>;

const recover = (f: Fixture) => f.runtime.projections.recover();
const instructions = (f: Fixture) => f.runtime.projections.instructions;
const journals = (f: Fixture) =>
  f.store.entries<Record<string, unknown>>("instruction-guarded-journal:");
const markers = (f: Fixture) =>
  f.store.entries<Record<string, unknown>>("instruction-uninstall:");
const cleanups = (f: Fixture) =>
  [
    ...f.store.entries<Record<string, unknown>>("instruction-guarded-cleanup:"),
    ...f.store.entries<Record<string, unknown>>("instruction-cleanup:"),
  ] as [string, Record<string, unknown>][];
const temps = (dir: string) =>
  readdirSync(dir).filter((name) => name.startsWith(".skillplane-instructions-"));
const refusal = (code: string): unknown => expect.objectContaining({ code });
function failReadOnce(path: string) {
  const state = { failed: false };
  const check = (found: string) => {
    if (found !== path || state.failed) return;
    state.failed = true;
    throw Object.assign(new Error("read failed"), { code: "EIO" });
  };
  return { state, check };
}
/** Whether a look asks only which file is at the path, throwing when it is gone. */
const identityLook = (options: Parameters<typeof NodeFs.lstatSync>[1]) =>
  options?.bigint === true && options.throwIfNoEntry === undefined;
/** What the target keeps while a write or uninstall of it is not certain. */
const kept = (f: Fixture) => ({
  record: f.store.get<InstructionRecord>(`instruction:${f.id}`),
  history: f.store.entries(`instruction-history:${f.id}:`),
  adoption: instructions(f).adoption(f.id),
  owners: instructions(f).owners(f.id),
});
async function state(f: Fixture): Promise<string | undefined> {
  const report = (await f.runtime.doctor(false, f.project)) as {
    instructions: { state: string }[];
  };
  return report.instructions[0]?.state;
}

/** A managed file at v2, with the original kept for rollback. */
async function updated(f: Fixture): Promise<string> {
  const skillId = await managed(f);
  await publish(f.provider, skillId, v2);
  await f.runtime.sync(f.project);
  return skillId;
}
/** Stops a sync at point, as a killed process would. */
async function stopSync(f: Fixture, point: ProjectionFault): Promise<void> {
  const resume = faultAt(f, point, () => {
    throw new Error("process stopped");
  });
  await expect(f.runtime.sync(f.project)).rejects.toThrow("process stopped");
  resume();
  expect(journals(f)).toHaveLength(1);
}
function stopUninstall(f: Fixture, point: ProjectionFault, act?: () => void): void {
  const resume = faultAt(f, point, () => {
    act?.();
    throw new Error("process stopped");
  });
  expect(() => f.runtime.uninstallInstructions(f.id)).toThrow("process stopped");
  resume();
  expect(markers(f)).toHaveLength(1);
}
/** Moves dir away and puts nothing, a directory or a symlink at its path. */
type Loss = "missing" | "directory" | "symlink";
const losses: Loss[] = ["missing", "directory", "symlink"];
function lose(f: Fixture, dir: string, loss: Loss): () => void {
  if (loss !== "missing") return swap(f, dir, loss).restore;
  renameSync(dir, `${dir}.moved`);
  return () => {
    renameSync(`${dir}.moved`, dir);
  };
}

describe.skipIf(!posix)("a sync whose target's directory does not come back", () => {
  it.each(losses)("waits a day, then ends uncommitted (%s)", async (loss) => {
    const f = fixture();
    await publish(f.provider, await updated(f), v3);
    const before = kept(f);
    await stopSync(f, "after-rename");
    lose(f, f.dir, loss);
    // The same bytes under the same name still are not the renamed file.
    if (loss === "directory") writeFileSync(f.claude, v3);
    const replacement = loss === "missing" ? null : outsideState({ outside: f.dir });

    pass(24 * HOUR);
    expect(recover(f)).toEqual([]);
    expect(journals(f)).toHaveLength(1);
    expect(kept(f)).toEqual(before);
    expect(await state(f)).toBe("RECOVERY_PENDING");

    pass(1);
    expect(recover(f)).toEqual([]);
    expect(journals(f)).toEqual([]);
    expect(kept(f)).toEqual(before);
    expect(existsSync(f.dir) ? outsideState({ outside: f.dir }) : null).toEqual(
      replacement,
    );
    expect(readFileSync(join(f.moved, "CLAUDE.md"), "utf8")).toBe(v3);
    expect(await state(f)).toBe(loss === "directory" ? "diverged" : "missing");
  });

  it.each([
    { when: "before", age: 0, left: 1 },
    { when: "after", age: 24 * HOUR + 1, left: 0 },
  ])(
    "keeps to the limit when it leaves during recovery $when it",
    async ({ age, left }) => {
      const f = fixture();
      await publish(f.provider, await updated(f), v3);
      const before = kept(f);
      await stopSync(f, "after-rename");
      pass(age);
      let restore: (() => void) | undefined;
      hooks.identified = (path) => {
        if (path === f.dir) restore ??= lose(f, f.dir, "missing");
      };
      expect(instructions(f).recover()).toEqual([]);
      hooks.identified = undefined;
      expect(journals(f)).toHaveLength(left);
      expect(kept(f)).toEqual(before);
      requireValue(restore)();
      expect(instructions(f).recover()).toEqual(left ? [f.id] : []);
      expect(kept(f).record?.digest).toBe(sha(left ? v3 : v2));
    },
  );

  it("finishes when the directory is back before the limit", async () => {
    const f = fixture();
    await publish(f.provider, await updated(f), v3);
    await stopSync(f, "after-rename");
    const restore = lose(f, f.dir, "directory");
    pass(23 * HOUR);
    expect(recover(f)).toEqual([]);
    restore();
    expect(recover(f)).toEqual([f.id]);
    expect(kept(f).record?.digest).toBe(sha(v3));
    expect(await state(f)).toBe("in-sync");
  });

  it.each(["basis", "release"] as const)(
    "holds a superseded journal with a changed %s until the directory returns",
    async (reason) => {
      const f = fixture();
      await publish(f.provider, await updated(f), v3);
      await stopSync(f, "after-rename");
      // Model a store change committed while the interrupted writer was live.
      if (reason === "basis") {
        const record = requireValue(kept(f).record);
        f.store.set(`instruction:${f.id}`, { ...record, eventId: "newer-event" });
      } else f.store.set(`instruction-release:${f.id}`, "newer-release");
      const before = kept(f);
      const restore = lose(f, f.dir, "missing");
      pass(24 * HOUR);
      expect(recover(f)).toEqual([]);
      expect(journals(f)).toHaveLength(1);
      expect(await state(f)).toBe("RECOVERY_PENDING");
      restore();
      expect(recover(f)).toEqual([]);
      expect(journals(f)).toEqual([]);
      expect(kept(f)).toEqual(before);
      expect(readFileSync(f.claude, "utf8")).toBe(v3);
    },
  );
});

describe.skipIf(!posix)("a directory lost during durability checks", () => {
  it.each(deadlines)(
    "applies the sync deadline when the directory moves $when it",
    async ({ age, left }) => {
      const f = fixture();
      await publish(f.provider, await updated(f), v3);
      await stopSync(f, "after-rename");
      const before = kept(f);
      pass(age);
      hooks.beforeDirectorySync = (path) => {
        if (path === f.dir) lose(f, f.dir, "missing");
      };
      expect(instructions(f).recover()).toEqual([]);
      expect(existsSync(f.dir)).toBe(false);
      expect(journals(f)).toHaveLength(left);
      expect(kept(f)).toEqual(before);
    },
  );

  it("keeps the expired sync pending on an I/O failure with the directory still there", async () => {
    const f = fixture();
    await publish(f.provider, await updated(f), v3);
    await stopSync(f, "after-rename");
    const before = kept(f);
    pass(24 * HOUR + 1);
    let failed = false;
    hooks.beforeDirectorySync = (path) => {
      if (path !== f.dir) return;
      failed = true;
      throw Object.assign(new Error("sync failed"), { code: "EIO" });
    };
    expect(instructions(f).recover()).toEqual([]);
    expect(failed).toBe(true);
    expect(journals(f)).toHaveLength(1);
    expect(kept(f)).toEqual(before);
  });
});

describe.skipIf(!posix)("a landed write whose kept version is lost", () => {
  const versionDirectory = async (f: Fixture, skillId: string) => {
    const { version } = await f.provider.retrieve(skillId);
    return join(f.generations, encodeURIComponent(version.id));
  };

  it.each(["missing", "directory"] as const)(
    "finishes once the real directory is back (%s)",
    async (loss) => {
      const f = fixture();
      const skillId = await updated(f);
      await publish(f.provider, skillId, v3);
      const before = kept(f);
      await stopSync(f, "after-rename");
      const restore = lose(f, await versionDirectory(f, skillId), loss);
      pass(23 * HOUR);
      expect(recover(f)).toEqual([]);
      expect(kept(f)).toEqual(before);
      expect(readFileSync(requireValue(before.record).generation, "utf8")).toBe(v2);
      expect(await state(f)).toBe("RECOVERY_PENDING");

      restore();
      expect(recover(f)).toEqual([f.id]);
      expect(kept(f).record?.digest).toBe(sha(v3));
      expect(await state(f)).toBe("in-sync");
    },
  );

  it.each(["rollback", "uninstall"] as const)(
    "records nothing after the limit and allows a forced %s",
    async (command) => {
      const f = fixture();
      const skillId = await updated(f);
      await publish(f.provider, skillId, v3);
      const before = kept(f);
      await stopSync(f, "after-rename");
      lose(f, await versionDirectory(f, skillId), "directory");
      pass(24 * HOUR + 1);
      expect(recover(f)).toEqual([]);
      expect(journals(f)).toEqual([]);
      expect(cleanups(f)).toEqual([]);
      expect(kept(f)).toEqual(before);
      expect(readFileSync(f.claude, "utf8")).toBe(v3);
      expect(await state(f)).toBe("diverged");

      const run = (force: boolean) =>
        command === "rollback"
          ? instructions(f).rollback(f.id, force)
          : f.runtime.uninstallInstructions(f.id, force);
      expect(() => run(false)).toThrow(refusal("PROJECTION_DIVERGED") as Error);
      const { backup } = run(true);
      expect(readFileSync(requireValue(backup).path, "utf8")).toBe(v3);
      expect(readFileSync(f.claude, "utf8")).toBe(original);
    },
  );

  it("waits for the kept file even when its directory looks the same", async () => {
    const f = fixture();
    const skillId = await updated(f);
    await publish(f.provider, skillId, v3);
    const before = kept(f);
    await stopSync(f, "after-rename");
    // As when a new directory gets the inode of the one that was deleted.
    for (const name of readdirSync(await versionDirectory(f, skillId)))
      unlinkSync(join(await versionDirectory(f, skillId), name));
    expect(recover(f)).toEqual([]);
    expect(await state(f)).toBe("RECOVERY_PENDING");
    pass(24 * HOUR + 1);
    expect(recover(f)).toEqual([]);
    expect(kept(f)).toEqual(before);
    expect(await state(f)).toBe("diverged");
  });

  it("waits while the kept file holds other bytes", async () => {
    const f = fixture();
    const skillId = await updated(f);
    await publish(f.provider, skillId, v3);
    const before = kept(f);
    await stopSync(f, "after-rename");
    const directory = await versionDirectory(f, skillId);
    const file = join(directory, requireValue(readdirSync(directory)[0]));
    expect(readFileSync(file, "utf8")).toBe(v3);
    writeFileSync(file, mine);
    expect(recover(f)).toEqual([]);
    expect(kept(f)).toEqual(before);
    expect(await state(f)).toBe("RECOVERY_PENDING");

    pass(24 * HOUR + 1);
    expect(recover(f)).toEqual([]);
    expect(journals(f)).toEqual([]);
    expect(kept(f)).toEqual(before);
    expect(await state(f)).toBe("diverged");
  });

  it.each([
    { when: "before", age: 0, left: 1, reported: "RECOVERY_PENDING" },
    { when: "after", age: 24 * HOUR + 1, left: 0, reported: "diverged" },
  ])(
    "records nothing when the kept file goes during recovery $when the limit",
    async ({ age, left, reported }) => {
      const f = fixture();
      const skillId = await updated(f);
      await publish(f.provider, skillId, v3);
      const before = kept(f);
      await stopSync(f, "after-rename");
      const directory = await versionDirectory(f, skillId);
      pass(age);
      let removed = 0;
      hooks.directorySynced = (path) => {
        if (path !== f.dir) return;
        for (const name of readdirSync(directory)) {
          unlinkSync(join(directory, name));
          removed++;
        }
      };
      expect(recover(f)).toEqual([]);
      expect(removed).toBe(1);
      expect(journals(f)).toHaveLength(left);
      expect(kept(f)).toEqual(before);
      expect(await state(f)).toBe(reported);
    },
  );

  const replaceFile = (path: string) => {
    // Written while the old file exists, so it cannot get that file's inode.
    writeFileSync(`${path}.new`, readFileSync(path));
    renameSync(`${path}.new`, path);
  };
  // Each happens after the last read of the kept file's bytes, which still
  // returns the right ones, and before the write is recorded.
  const lateChanges: [string, (f: Fixture, directory: string, file: string) => void][] =
    [
      [
        "the kept directory is moved away",
        (f, directory) => void lose(f, directory, "missing"),
      ],
      [
        "another directory takes the kept one's place",
        (f, directory, file) => {
          lose(f, directory, "directory");
          writeFileSync(file, v3);
        },
      ],
      [
        "the kept file is replaced",
        (_f, _directory, file) => {
          replaceFile(file);
        },
      ],
      [
        "the kept file is edited",
        (_f, _directory, file) => {
          writeFileSync(file, mine);
        },
      ],
      ["the target's directory is moved away", (f) => void lose(f, f.dir, "directory")],
      [
        "the target is replaced",
        (f) => {
          replaceFile(f.claude);
        },
      ],
    ];
  it.each(
    lateChanges.flatMap(([what, change]) => [
      { what, change, when: "before", age: 0, left: 1 },
      { what, change, when: "after", age: 24 * HOUR + 1, left: 0 },
    ]),
  )(
    "records nothing when $what during the last read $when the limit",
    async ({ change, age, left }) => {
      const f = fixture();
      const skillId = await updated(f);
      await publish(f.provider, skillId, v3);
      const before = kept(f);
      await stopSync(f, "after-rename");
      const directory = await versionDirectory(f, skillId);
      const file = join(directory, requireValue(readdirSync(directory)[0]));
      pass(age);
      // After the sync the target is read first and the kept file last.
      let reads = 0;
      hooks.directorySynced = (path) => {
        if (path !== f.dir) return;
        hooks.directorySynced = undefined;
        hooks.hashed = () => {
          if (++reads === 2) change(f, directory, file);
        };
      };
      expect(instructions(f).recover()).toEqual([]);
      hooks.hashed = undefined;
      expect(reads).toBe(2);
      expect(journals(f)).toHaveLength(left);
      expect(kept(f)).toEqual(before);
    },
  );

  it.each(["moving it away", "adopting it"])(
    "reports a first write as a collision after the limit, which ends by %s",
    async (step) => {
      const f = fixture();
      const skillId = await created(f, v2, false);
      await stopSync(f, "after-rename");
      lose(f, await versionDirectory(f, skillId), "missing");
      expect(recover(f)).toEqual([]);
      expect(await state(f)).toBe("RECOVERY_PENDING");
      pass(24 * HOUR + 1);
      expect(recover(f)).toEqual([]);
      expect(kept(f)).toMatchObject({ record: undefined, owners: [] });
      expect(readFileSync(f.claude, "utf8")).toBe(v2);
      expect(await state(f)).toBe("collision");
      // Without a record there is nothing to force; the guide names what works.
      expect(() => instructions(f).rollback(f.id, true)).toThrow(
        refusal("PROJECTION_NOT_FOUND") as Error,
      );
      expect(() => f.runtime.uninstallInstructions(f.id, true)).toThrow(
        refusal("PROJECTION_NOT_FOUND") as Error,
      );
      if (step === "adopting it") {
        await f.runtime.adoptInstructions(f.project, f.claude);
        expect(await state(f)).toBe("adopted");
      } else {
        renameSync(f.claude, join(f.root, "aside"));
        await f.runtime.sync(f.project);
        expect(await state(f)).toBe("in-sync");
      }
      expect(readFileSync(f.claude, "utf8")).toBe(v2);
    },
  );

  it.each(deadlines)(
    "handles a second hard link on the kept version $when the limit",
    async ({ when, age, left }) => {
      const f = fixture();
      const skillId = await updated(f);
      await publish(f.provider, skillId, v3);
      const before = kept(f);
      await stopSync(f, "after-rename");
      const directory = await versionDirectory(f, skillId);
      const file = join(directory, requireValue(readdirSync(directory)[0]));
      const link = join(f.outside, "linked");
      linkSync(file, link);
      const linked = () => {
        const { dev, ino, mode, nlink, mtimeNs } = lstatSync(link, { bigint: true });
        return { dev, ino, mode, nlink, mtimeNs, text: readFileSync(link, "utf8") };
      };
      const untouched = linked();
      pass(age);
      expect(recover(f)).toEqual([]);
      expect(journals(f)).toHaveLength(left);
      expect(kept(f)).toEqual(before);
      expect(linked()).toEqual(untouched);
      expect(readFileSync(f.claude, "utf8")).toBe(v3);
      expect(await state(f)).toBe(left ? "RECOVERY_PENDING" : "diverged");
      if (when === "before") {
        // Without the second link the write finishes.
        unlinkSync(link);
        expect(recover(f)).toEqual([f.id]);
        expect(await state(f)).toBe("in-sync");
        return;
      }
      const { backup } = instructions(f).rollback(f.id, true);
      expect(readFileSync(requireValue(backup).path, "utf8")).toBe(v3);
      expect(readFileSync(f.claude, "utf8")).toBe(original);
      expect(linked()).toEqual(untouched);
    },
  );

  it.each(deadlines)(
    "refuses a symlink that replaces the kept directory before its last check $when the limit",
    async ({ age, left }) => {
      const f = fixture();
      const skillId = await updated(f);
      await publish(f.provider, skillId, v3);
      const before = kept(f);
      await stopSync(f, "after-rename");
      const directory = await versionDirectory(f, skillId);
      let checks = 0;
      hooks.directorySynced = (path) => {
        if (path !== f.dir) return;
        hooks.identified = (checked) => {
          if (checked !== directory || ++checks !== 2) return;
          lose(f, directory, "missing");
          symlinkSync(`${directory}.moved`, directory, "dir");
        };
      };
      pass(age);
      expect(instructions(f).recover()).toEqual([]);
      expect(checks).toBe(2);
      expect(journals(f)).toHaveLength(left);
      expect(kept(f)).toEqual(before);
    },
  );

  it.each(deadlines)(
    "records nothing when the final target lookup loses the kept file $when the limit",
    async ({ age, left }) => {
      const f = fixture();
      const skillId = await updated(f);
      await publish(f.provider, skillId, v3);
      const before = kept(f);
      await stopSync(f, "after-rename");
      const directory = await versionDirectory(f, skillId);
      const file = join(directory, requireValue(readdirSync(directory)[0]));
      let checks = 0;
      hooks.directorySynced = (path) => {
        if (path !== f.dir) return;
        hooks.identified = (checked) => {
          if (checked !== directory || ++checks !== 2) return;
          hooks.checkingRevision = (filePath) => {
            if (filePath !== f.claude) return;
            hooks.checkingRevision = undefined;
            unlinkSync(file);
          };
        };
      };
      pass(age);
      expect(instructions(f).recover()).toEqual([]);
      expect(existsSync(file)).toBe(false);
      expect(journals(f)).toHaveLength(left);
      expect(kept(f)).toEqual(before);
    },
  );
});

describe.skipIf(!posix)("an uninstall whose directory does not come back", () => {
  it.each(losses)(
    "waits past the limit until the directory is back (%s)",
    async (loss) => {
      const f = fixture();
      await created(f, v2);
      stopUninstall(f, "before-unlink", () => {
        unlinkSync(f.claude);
      });
      const before = kept(f);
      const pending = markers(f);
      const restore = lose(f, f.dir, loss);
      for (let run = 0; run < 2; run++) {
        pass(24 * HOUR + 1);
        expect(recover(f)).toEqual([]);
        expect(markers(f)).toEqual(pending);
        await expect(f.runtime.sync(f.project)).rejects.toEqual(
          refusal(loss === "symlink" ? "SYMLINK_FORBIDDEN" : "PROJECTION_BUSY"),
        );
        expect(existsSync(f.claude)).toBe(false);
        expect(kept(f)).toEqual(before);
      }
      restore();
      expect(recover(f)).toEqual([f.id]);
      expect(markers(f)).toEqual([]);
      expect(kept(f)).toMatchObject({ record: undefined, owners: [] });
    },
  );
});

describe("a journal that recorded no directory", () => {
  it("is never committed, even when the target is the renamed file", async () => {
    const f = fixture();
    await publish(f.provider, await updated(f), v3);
    const before = kept(f);
    await stopSync(f, "after-rename");
    const [key, journal] = requireValue(journals(f)[0]);
    delete journal.directory;
    delete journal.generationDirectory;
    f.store.delete(key);
    f.store.set(key.replace("guarded-", ""), journal);

    expect(recover(f)).toEqual([]);
    expect(f.store.entries("instruction-journal:")).toEqual([]);
    expect(cleanups(f)).toEqual([]);
    expect(kept(f)).toEqual(before);
    expect(readFileSync(f.claude, "utf8")).toBe(v3);
    expect(await state(f)).toBe("diverged");
  });
});

describe.skipIf(!posix)("recovery after a failed read", () => {
  it.each(["target directory", "kept version"] as const)(
    "retries a landed write after an EIO reading its %s",
    async (source) => {
      const f = fixture();
      await publish(f.provider, await updated(f), v3);
      await stopSync(f, "after-rename");
      const [, journal] = requireValue(journals(f)[0]);
      const { generation } = journal.record as InstructionRecord;
      const fault = failReadOnce(source === "target directory" ? f.dir : generation);
      if (source === "target directory") hooks.beforeStat = fault.check;
      else hooks.beforeOpen = fault.check;
      pass(24 * HOUR + 1);

      expect(recover(f)).toEqual([]);
      expect(fault.state.failed).toBe(true);
      expect(journals(f)).toHaveLength(1);
      expect(recover(f)).toEqual([f.id]);
      expect(kept(f).record?.digest).toBe(sha(v3));
      expect(journals(f)).toEqual([]);
    },
  );

  it.each(
    (["temp file", "written file"] as const).flatMap((source) =>
      (["first", "last"] as const).map((look) => ({ source, look })),
    ),
  )(
    "retries a landed write after an EIO at the $look look at its $source",
    async ({ source, look }) => {
      const f = fixture();
      await publish(f.provider, await updated(f), v3);
      await stopSync(f, "after-rename");
      const before = kept(f);
      const { temp } = requireValue(journals(f)[0])[1];
      if (typeof temp !== "string") throw new Error("missing staged path");
      const fault = failReadOnce(source === "temp file" ? temp : f.claude);
      const arm = () => {
        hooks.beforeStat = (path, options) => {
          if (source === "temp file" || identityLook(options)) fault.check(path);
        };
      };
      if (look === "first") arm();
      else
        hooks.directorySynced = (path) => {
          if (path === f.dir) arm();
        };
      pass(24 * HOUR + 1);

      expect(recover(f)).toEqual([]);
      expect(fault.state.failed).toBe(true);
      expect(journals(f)).toHaveLength(1);
      expect(kept(f)).toEqual(before);
      expect(recover(f)).toEqual([f.id]);
      expect(kept(f).record?.digest).toBe(sha(v3));
      expect(journals(f)).toEqual([]);
    },
  );

  it.each(["bytes", "identity"] as const)(
    "keeps a staged cleanup entry after an EIO reading its %s until the next pass",
    async (source) => {
      const f = fixture();
      await publish(f.provider, await updated(f), v3);
      await stopSync(f, "before-swap");
      const interrupted = faultAt(f, "before-discard", () => {
        throw new Error("process stopped before discard");
      });
      expect(() => recover(f)).toThrow("process stopped before discard");
      interrupted();
      const [, entry] = requireValue(cleanups(f)[0]);
      if (typeof entry.temp !== "string") throw new Error("missing staged path");
      const fault = failReadOnce(entry.temp);
      if (source === "bytes") hooks.beforeOpen = fault.check;
      else
        hooks.beforeStat = (path, options) => {
          if (identityLook(options)) fault.check(path);
        };
      pass(24 * HOUR + 1);

      recover(f);
      expect(fault.state.failed).toBe(true);
      expect(cleanups(f)).toHaveLength(1);
      expect(readFileSync(entry.temp, "utf8")).toBe(v3);
      recover(f);
      expect(cleanups(f)).toEqual([]);
      expect(existsSync(entry.temp)).toBe(false);
    },
  );
});

describe.skipIf(!posix)("a cleanup entry whose directory is away", () => {
  it("preserves the temp path when cleanup of an expired sync could race with reuse", async () => {
    const f = fixture();
    await publish(f.provider, await updated(f), v3);
    await stopSync(f, "before-swap");
    const temp = join(f.dir, requireValue(temps(f.dir)[0]));
    const restore = lose(f, f.dir, "missing");
    pass(24 * HOUR + 1);
    recover(f);
    restore();

    let checked = 0;
    hooks.identified = (path) => {
      if (path !== f.dir || ++checked !== 2) return;
      renameSync(temp, join(f.root, "staged-aside"));
      writeFileSync(temp, mine);
    };
    expect(recover(f)).toEqual([]);
    expect(cleanups(f)).toEqual([]);
    expect(checked).toBe(2);
    expect(readFileSync(temp, "utf8")).toBe(mine);
  });

  it("leaves a reused sync temp name in the original directory after expiry", async () => {
    const f = fixture();
    await publish(f.provider, await updated(f), v3);
    await stopSync(f, "after-rename");
    const { temp } = requireValue(journals(f)[0])[1];
    if (typeof temp !== "string") throw new Error("expected a staged temp path");
    expect(existsSync(temp)).toBe(false);
    writeFileSync(temp, mine);
    const restore = lose(f, f.dir, "missing");
    pass(24 * HOUR + 1);
    recover(f);
    expect(cleanups(f)).toHaveLength(1);
    restore();
    expect(recover(f)).toEqual([]);
    expect(cleanups(f)).toEqual([]);
    expect(readFileSync(temp, "utf8")).toBe(mine);
    expect(readFileSync(f.claude, "utf8")).toBe(v3);
  });

  /** Leaves a retired temp file behind, with its directory moved away. */
  async function retired(f: Fixture, loss: Loss) {
    await publish(f.provider, await updated(f), v3);
    await stopSync(f, "before-swap");
    const temp = requireValue(temps(f.dir)[0]);
    const resume = faultAt(f, "before-discard", () => {
      throw new Error("process stopped");
    });
    expect(() => recover(f)).toThrow("process stopped");
    resume();
    expect(journals(f)).toEqual([]);
    expect(cleanups(f)).toHaveLength(1);
    const restore = lose(f, f.dir, loss);
    if (loss === "directory") writeFileSync(join(f.dir, temp), mine);
    return { temp, restore };
  }

  it.each(losses)("is forgotten after the limit (%s)", async (loss) => {
    const f = fixture();
    const { temp } = await retired(f, loss);
    pass(24 * HOUR);
    recover(f);
    expect(cleanups(f)).toHaveLength(1);
    pass(1);
    recover(f);
    expect(cleanups(f)).toEqual([]);
    expect(temps(f.moved)).toEqual([temp]);
    if (loss === "directory")
      expect(readFileSync(join(f.dir, temp), "utf8")).toBe(mine);
  });

  it("removes the temp file when the directory is back before the limit", async () => {
    const f = fixture();
    const { restore } = await retired(f, "directory");
    pass(23 * HOUR);
    recover(f);
    restore();
    recover(f);
    expect(temps(f.dir)).toEqual([]);
    expect(cleanups(f)).toEqual([]);
  });

  it("starts the wait on the first pass for an entry without a time", async () => {
    const f = fixture();
    await retired(f, "missing");
    const [key, entry] = requireValue(cleanups(f)[0]);
    delete entry.retiredAt;
    f.store.set(key, entry);
    pass(48 * HOUR);
    recover(f);
    expect(cleanups(f)).toEqual([
      [key, { ...entry, retiredAt: new Date().toISOString() }],
    ]);
    pass(24 * HOUR + 1);
    recover(f);
    expect(cleanups(f)).toEqual([]);
  });

  it("keeps recovery going while another process holds the store lock", async () => {
    const f = fixture();
    await retired(f, "missing");
    const [key, entry] = requireValue(cleanups(f)[0]);
    delete entry.retiredAt;
    f.store.set(key, entry);
    f.store.db.exec("PRAGMA busy_timeout=0");
    const other = f.reopen();
    other.db.exec("BEGIN IMMEDIATE");
    expect(instructions(f).recover()).toEqual([]);
    expect(cleanups(f)).toEqual([[key, entry]]);
    other.db.exec("ROLLBACK");
    recover(f);
    expect(cleanups(f)[0]?.[1]).toHaveProperty("retiredAt");
  });

  it("deletes nothing through a symlink when it recorded no directory", () => {
    const f = fixture();
    const temp = join(f.root, "linked", ".skillplane-instructions-stray");
    symlinkSync(f.outside, dirname(temp), "dir");
    writeFileSync(join(f.outside, basename(temp)), mine);
    const before = outsideState(f);
    f.store.set("instruction-cleanup:stray", { temp });
    recover(f);
    expect(cleanups(f)).toHaveLength(1);
    pass(24 * HOUR + 1);
    recover(f);
    expect(cleanups(f)).toEqual([]);
    expect(outsideState(f)).toEqual(before);
  });

  it("leaves a legacy temp file untouched while other cleanup entries progress", () => {
    const f = fixture();
    const key = "instruction-cleanup:legacy";
    const temp = join(f.dir, ".skillplane-instructions-legacy");
    const absent = join(f.dir, ".skillplane-instructions-absent");
    const guarded = join(f.dir, ".skillplane-instructions-guarded");
    const later = join(f.dir, ".skillplane-instructions-later");
    writeFileSync(temp, mine);
    writeFileSync(guarded, "partial");
    writeFileSync(later, "partial");
    f.store.set(key, { temp });
    f.store.set("instruction-cleanup:absent", { temp: absent });
    f.store.set("instruction-cleanup:guarded", {
      temp: guarded,
      directory: directoryIdentity(f.dir),
    });
    f.store.set("instruction-cleanup:z-later", {
      temp: later,
      directory: directoryIdentity(f.dir),
    });

    recover(f);
    const retiredAt = new Date().toISOString();
    expect(readFileSync(temp, "utf8")).toBe(mine);
    expect(cleanups(f)).toEqual([[key, { temp, retiredAt }]]);
    expect(existsSync(guarded)).toBe(false);
    expect(existsSync(later)).toBe(false);

    pass(24 * HOUR);
    recover(f);
    expect(cleanups(f)).toEqual([[key, { temp, retiredAt }]]);
    expect(readFileSync(temp, "utf8")).toBe(mine);

    pass(1);
    recover(f);
    expect(cleanups(f)).toEqual([]);
    expect(readFileSync(temp, "utf8")).toBe(mine);
  });
});
