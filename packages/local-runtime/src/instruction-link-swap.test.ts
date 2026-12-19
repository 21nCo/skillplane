import {
  chmodSync,
  linkSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  Projections,
  requireValue,
  type InstructionRecord,
  type ProjectionFault,
} from "./index.js";
import { directoryIdentity, writeAtomic } from "./files.js";
import {
  approve,
  claudeInstructionFixtures,
  original,
  publish,
  sha,
} from "./instruction-test-helpers.js";

// Another program running as the same user swaps a link or a directory under
// an instructions target while Skillplane works on it. Hard links and
// symlinks are POSIX here; Windows targets are out of scope.
const posix = process.platform !== "win32";

const v2 = "# Global agents\n\nPrefer small commits.\n";
const sentinelText = "sentinel: not Skillplane's file\n";
const createFixture = claudeInstructionFixtures("skillplane-swap-");

/**
 * A temporary HOME with a Claude instructions file and, outside the target's
 * directory, a sentinel file plus a decoy that holds whatever bytes would
 * tempt a write: the files a swapped link or directory points at.
 */
function fixture() {
  const fixture = createFixture();
  const outside = join(fixture.root, "outside");
  mkdirSync(outside, { mode: 0o700 });
  const sentinel = join(outside, "sentinel");
  writeFileSync(sentinel, sentinelText);
  chmodSync(sentinel, 0o644);
  const decoy = join(outside, "CLAUDE.md");
  writeFileSync(decoy, original);
  chmodSync(decoy, 0o644);
  return { ...fixture, outside, sentinel, decoy };
}
type Fixture = ReturnType<typeof fixture>;

/** Adopts the file and syncs its published draft: managed, holding original. */
async function managed(f: Fixture): Promise<string> {
  const adopted = await f.runtime.adoptInstructions(f.project, f.claude);
  const draft = requireValue(adopted.draft);
  await approve(f.provider, draft.skill.id, draft.versionId);
  await f.runtime.sync(f.project);
  return draft.skill.id;
}
interface FileState {
  bytes: string;
  mode: number;
  ino: number;
}
/** Every file in the outside directory: its bytes, mode and inode. */
function outsideState(f: Fixture): Record<string, FileState> {
  return Object.fromEntries(
    readdirSync(f.outside).map((name) => {
      const stat = lstatSync(join(f.outside, name));
      return [
        name,
        {
          bytes: readFileSync(join(f.outside, name), "utf8"),
          mode: stat.mode & 0o777,
          ino: stat.ino,
        },
      ];
    }),
  );
}
/** Skillplane's temp files left in the target's directory. */
const temps = (f: Fixture) =>
  readdirSync(dirname(f.claude)).filter(
    (name) => name.startsWith(".skillplane-") && name !== ".skillplane-projections",
  );

/** Runs every command through projections that call act once, at point. */
function faultAt(f: Fixture, point: ProjectionFault, act: () => void): void {
  let fired = false;
  (f.runtime as unknown as { projections: Projections }).projections = new Projections(
    f.store,
    (at) => {
      if (at !== point || fired) return;
      fired = true;
      act();
    },
  );
}
function noFaults(f: Fixture): void {
  (f.runtime as unknown as { projections: Projections }).projections = new Projections(
    f.store,
  );
}

type Swap = "symlink" | "directory";
/**
 * Moves dir away and puts a symlink to the outside directory, or a new empty
 * directory, at its path. Returns the check that nothing landed in the
 * replacement and the step that puts the real directory back.
 */
function swap(
  f: Fixture,
  dir: string,
  kind: Swap,
): { replacementEmpty: () => void; restore: () => void; moved: string } {
  const moved = `${dir}.moved`;
  renameSync(dir, moved);
  if (kind === "symlink") symlinkSync(f.outside, dir, "dir");
  else mkdirSync(dir, { mode: 0o700 });
  return {
    moved,
    replacementEmpty: () => {
      if (kind === "directory") expect(readdirSync(dir)).toEqual([]);
    },
    restore: () => {
      rmSync(dir, { recursive: true, force: true });
      renameSync(moved, dir);
    },
  };
}

const kinds: Swap[] = ["symlink", "directory"];
const valid = new Set(["in-sync", "adopted", "not-synced", "missing", "diverged"]);
async function doctorClean(f: Fixture): Promise<void> {
  const report = (await f.runtime.doctor(false, f.project)) as {
    instructions: { path: string; state: string }[];
  };
  for (const row of report.instructions) expect(valid).toContain(row.state);
}
const record = (f: Fixture) => f.store.get<InstructionRecord>(`instruction:${f.id}`);

it("keeps an interrupted guarded sync out of legacy recovery", async () => {
  const f = fixture();
  const skillId = await managed(f);
  await publish(f.provider, skillId, v2);
  const snapshot = await f.provider.retrieve(skillId);
  const target = { adapter: "claude", artifact: "global-agents" } as const;
  const crashing = new Projections(f.store, (point) => {
    if (point === "after-rename") throw new Error("process stopped");
  });
  expect(() => crashing.instructions.sync(snapshot, target, f.project)).toThrow(
    "process stopped",
  );

  expect(f.store.entries("instruction-journal:")).toEqual([]);
  expect(f.store.entries(`instruction-guarded-journal:${f.id}:`)).toHaveLength(1);
  expect(() => f.runtime.projections.instructions.uninstall(f.id)).toThrow(
    expect.objectContaining({ code: "RECOVERY_PENDING" }),
  );
  expect(f.runtime.projections.recover()).toEqual([f.id]);
  expect(f.store.entries("instruction-guarded-journal:")).toEqual([]);
  expect(record(f)?.digest).toBe(sha(v2));
});

describe.skipIf(!posix)("a hard link planted at an instructions target", () => {
  it("is refused by sync, which leaves the linked file alone", async () => {
    const f = fixture();
    const skillId = await managed(f);
    await publish(f.provider, skillId, v2);
    unlinkSync(f.claude);
    linkSync(f.decoy, f.claude);
    const before = outsideState(f);
    await expect(f.runtime.sync(f.project)).rejects.toMatchObject({
      code: "UNSAFE_FILE",
    });
    expect(outsideState(f)).toEqual(before);
    expect(record(f)?.digest).toBe(sha(original));
    expect(await f.runtime.doctor(false, f.project)).toMatchObject({
      instructions: [{ id: f.id, state: "UNSAFE_FILE" }],
    });

    unlinkSync(f.claude);
    writeFileSync(f.claude, original);
    await f.runtime.sync(f.project);
    expect(readFileSync(f.claude, "utf8")).toBe(v2);
    await doctorClean(f);
  });

  it("is refused by adopt before its bytes are read or backed up", async () => {
    const f = fixture();
    unlinkSync(f.claude);
    linkSync(f.sentinel, f.claude);
    const before = outsideState(f);
    await expect(
      f.runtime.adoptInstructions(f.project, f.claude),
    ).rejects.toMatchObject({
      code: "UNSAFE_FILE",
    });
    expect(outsideState(f)).toEqual(before);
    expect(f.runtime.projections.instructions.adoption(f.id)).toBeUndefined();
    expect(() => readdirSync(f.backup)).toThrow();

    unlinkSync(f.claude);
    writeFileSync(f.claude, original);
    await f.runtime.adoptInstructions(f.project, f.claude);
    expect(f.runtime.projections.instructions.adoption(f.id)?.original.digest).toBe(
      sha(original),
    );
    await doctorClean(f);
  });
});

/**
 * One command interrupted at a fault point by a swap of a directory under its
 * target. It must refuse, leave the outside directory and any replacement
 * untouched and the real directory's target byte-identical, and complete once
 * the real directory is back.
 */
interface Case {
  command: string;
  point: ProjectionFault;
  /** Brings the target to the state the command starts from. */
  setup: (f: Fixture) => Promise<void>;
  /** The directory swapped: the target's own by default. */
  dir?: (f: Fixture) => string;
  run: (f: Fixture) => Promise<unknown>;
  /** The target's bytes before and after the command completes. */
  before: string;
  after: string;
}
const cases: Case[] = [
  ...(["before-write", "before-generation", "after-stage", "before-swap"] as const).map(
    (point): Case => ({
      command: "sync",
      point,
      setup: async (f) => {
        const skillId = await managed(f);
        await publish(f.provider, skillId, v2);
      },
      run: (f) => f.runtime.sync(f.project),
      before: original,
      after: v2,
    }),
  ),
  {
    command: "sync",
    point: "before-generation",
    setup: async (f) => {
      const skillId = await managed(f);
      await publish(f.provider, skillId, v2);
    },
    dir: (f) => f.generations,
    run: (f) => f.runtime.sync(f.project),
    before: original,
    after: v2,
  },
  {
    command: "adopt",
    point: "before-backup",
    setup: () => Promise.resolve(),
    run: (f) => f.runtime.adoptInstructions(f.project, f.claude),
    before: original,
    after: original,
  },
];

describe.skipIf(!posix)("a directory swapped under an instructions target", () => {
  for (const c of cases)
    for (const kind of kinds)
      it(`refuses ${c.command} at ${c.point} when ${c.dir ? "its generation directory" : "its directory"} becomes ${kind === "symlink" ? "a symlink" : "another directory"}`, async () => {
        const f = fixture();
        await c.setup(f);
        const dir = c.dir?.(f) ?? dirname(f.claude);
        const before = outsideState(f);
        let swapped: ReturnType<typeof swap> | undefined;
        faultAt(f, c.point, () => {
          swapped = swap(f, dir, kind);
        });
        await expect(Promise.resolve().then(() => c.run(f))).rejects.toMatchObject({
          code: "SYMLINK_FORBIDDEN",
        });
        const done = requireValue(swapped);
        expect(outsideState(f)).toEqual(before);
        done.replacementEmpty();
        const real = c.dir ? f.claude : join(done.moved, "CLAUDE.md");
        expect(readFileSync(real, "utf8")).toBe(c.before);

        done.restore();
        noFaults(f);
        await c.run(f);
        expect(readFileSync(f.claude, "utf8")).toBe(c.after);
        expect(temps(f)).toEqual([]);
        expect(f.store.entries("instruction-guarded-journal:")).toEqual([]);
        expect(f.store.entries("instruction-guarded-cleanup:")).toEqual([]);
        expect(outsideState(f)).toEqual(before);
        await doctorClean(f);
      });

  it("refuses an adoption whose backup directory becomes a symlink", async () => {
    const f = fixture();
    // An earlier adoption that was uninstalled left the backup directory.
    await f.runtime.adoptInstructions(f.project, f.claude);
    f.runtime.uninstallInstructions(f.id);
    const before = outsideState(f);
    let swapped: ReturnType<typeof swap> | undefined;
    faultAt(f, "before-backup", () => {
      swapped = swap(f, f.backup, "symlink");
    });
    await expect(
      f.runtime.adoptInstructions(f.project, f.claude),
    ).rejects.toMatchObject({
      code: "SYMLINK_FORBIDDEN",
    });
    expect(outsideState(f)).toEqual(before);
    expect(f.runtime.projections.instructions.adoption(f.id)).toBeUndefined();

    requireValue(swapped).restore();
    noFaults(f);
    await f.runtime.adoptInstructions(f.project, f.claude);
    expect(readdirSync(f.backup)).toEqual([sha(original).slice(7)]);
    await doctorClean(f);
  });

  it.each(["the generation tree", "a kept generation"])(
    "refuses a sync when %s becomes a symlink",
    async (directory) => {
      const f = fixture();
      const skillId = await managed(f);
      await publish(f.provider, skillId, v2);
      const wholeTree = directory === "the generation tree";
      // The existing-copy case has the exact bytes sync would keep.
      if (!wholeTree) writeFileSync(join(f.outside, "AGENTS.md"), v2);
      const before = outsideState(f);
      let swapped: ReturnType<typeof swap> | undefined;
      faultAt(f, "before-generation", () => {
        if (wholeTree) {
          swapped = swap(
            f,
            join(dirname(f.claude), ".skillplane-projections"),
            "symlink",
          );
          return;
        }
        const version = requireValue(
          readdirSync(f.generations).find(
            (name) =>
              name !== "backup" &&
              !name.endsWith(".moved") &&
              readdirSync(join(f.generations, name)).length === 0,
          ),
        );
        swapped = swap(f, join(f.generations, version), "symlink");
      });
      await expect(f.runtime.sync(f.project)).rejects.toMatchObject({
        code: "SYMLINK_FORBIDDEN",
      });
      expect(outsideState(f)).toEqual(before);
      expect(readFileSync(f.claude, "utf8")).toBe(original);

      requireValue(swapped).restore();
      noFaults(f);
      await f.runtime.sync(f.project);
      expect(readFileSync(f.claude, "utf8")).toBe(v2);
      await doctorClean(f);
    },
  );
});

describe.skipIf(!posix)("a checked atomic write", () => {
  it("refuses before the rename without unlinking a same-named file in the replacement", () => {
    const f = fixture();
    const dir = join(f.root, "kept");
    mkdirSync(dir, { mode: 0o700 });
    const identity = directoryIdentity(dir);
    let calls = 0;
    const planted = ".skillplane-write-test";
    expect(() =>
      writeAtomic(join(dir, "AGENTS.md"), v2, {
        temp: { path: join(dir, planted), pending: false },
        check: () => {
          calls += 1;
          if (calls === 3) {
            // The temp file is staged: swap the directory and plant its name.
            renameSync(dir, `${dir}.moved`);
            symlinkSync(f.outside, dir, "dir");
            writeFileSync(join(f.outside, planted), sentinelText);
          }
          directoryIdentity(dir, identity);
        },
      }),
    ).toThrow(expect.objectContaining({ code: "SYMLINK_FORBIDDEN" }));
    expect(calls).toBe(3);
    expect(readFileSync(join(f.outside, planted), "utf8")).toBe(sentinelText);
    expect(readdirSync(`${dir}.moved`)).not.toContain("AGENTS.md");
  });

  it("creates no missing directory once checked", () => {
    const f = fixture();
    const dir = join(f.root, "missing", "kept");
    expect(() =>
      writeAtomic(join(dir, "AGENTS.md"), v2, {
        temp: { path: join(dir, ".skillplane-write-test"), pending: false },
        check: () => undefined,
      }),
    ).toThrow();
    expect(() => lstatSync(join(f.root, "missing"))).toThrow();
  });

  it("propagates a refusal after making the rename durable", () => {
    const { root } = fixture();
    const destination = join(root, "AGENTS.md");
    expect(() =>
      writeAtomic(destination, v2, {
        temp: { path: join(root, ".skillplane-write-test"), pending: false },
        check: () => {
          if (readdirSync(root).includes("AGENTS.md")) throw new Error("refused");
        },
      }),
    ).toThrow("refused");
  });
});
