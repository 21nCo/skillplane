import {
  chmodSync,
  linkSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  InstructionProjections,
  LocalStore,
  LocalWorkspaceProvider,
  Projections,
  Runtime,
  requireValue,
  type InstructionRecord,
  type ProjectionFault,
} from "./index.js";
import { directoryIdentity, writeAtomic } from "./files.js";

// Another program running as the same user swaps a link or a directory under
// an instructions target while Skillplane works on it. Hard links and
// symlinks are POSIX here; Windows targets are out of scope.
const posix = process.platform !== "win32";

const sha = (text: string | Uint8Array) =>
  `sha256:${createHash("sha256").update(text).digest("hex")}`;
const original = "# My agents file\n\nAlways run the tests.\n";
const v2 = "# Global agents\n\nPrefer small commits.\n";
const sentinelText = "sentinel: not Skillplane's file\n";
const roots: { root: string; store: LocalStore }[] = [];
afterEach(() => {
  vi.unstubAllEnvs();
  for (const { root, store } of roots.splice(0)) {
    store.close();
    rmSync(root, { recursive: true, force: true });
  }
});

/**
 * A temporary HOME with a Claude instructions file and, outside the target's
 * directory, a sentinel file plus a decoy that holds whatever bytes would
 * tempt a write: the files a swapped link or directory points at.
 */
function fixture(withFile = true) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "skillplane-swap-")));
  const home = join(root, "home");
  mkdirSync(home);
  vi.stubEnv("HOME", home);
  const store = new LocalStore(join(home, ".skillplane"));
  roots.push({ root, store });
  const runtime = new Runtime(store);
  const project = join(root, "project");
  mkdirSync(project);
  const context = runtime.setup(project, "Personal");
  runtime.configure(project, {
    ...context,
    instructions: [{ adapter: "claude", artifact: "global-agents" }],
  });
  const provider = new LocalWorkspaceProvider(store, context.primary.id);
  const claude = join(home, ".claude", "CLAUDE.md");
  mkdirSync(dirname(claude));
  if (withFile) {
    writeFileSync(claude, original);
    chmodSync(claude, 0o640);
  }
  const id = InstructionProjections.id(claude);
  const outside = join(root, "outside");
  mkdirSync(outside, { mode: 0o700 });
  const sentinel = join(outside, "sentinel");
  writeFileSync(sentinel, sentinelText);
  chmodSync(sentinel, 0o644);
  const decoy = join(outside, "CLAUDE.md");
  writeFileSync(decoy, original);
  chmodSync(decoy, 0o644);
  const generations = join(
    dirname(claude),
    ".skillplane-projections",
    "instructions",
    id,
  );
  return {
    root,
    store,
    runtime,
    project,
    provider,
    claude,
    id,
    outside,
    sentinel,
    decoy,
    generations,
    backup: join(generations, "backup"),
  };
}
type Fixture = ReturnType<typeof fixture>;

async function approve(f: Fixture, skillId: string, versionId: string) {
  const rows = (await f.provider.candidates(skillId)) as {
    reviewId: string;
    expectedUpdatedAt: string;
  }[];
  const row = requireValue(rows.find((r) => r.reviewId === versionId));
  await f.provider.decide(
    skillId,
    versionId,
    row.expectedUpdatedAt,
    true,
    "Ok",
    randomUUID(),
  );
}
async function publish(f: Fixture, skillId: string, text: string) {
  const current = await f.provider.retrieve(skillId);
  const amended = await f.provider.amend({
    skillId,
    baseVersionId: current.version.id,
    proposedBump: "minor",
    idempotencyKey: randomUUID(),
    changes: [
      {
        operation: "replace",
        path: "AGENTS.md",
        expectedSha256: sha(requireValue(current.bundle.files.get("AGENTS.md"))).slice(
          7,
        ),
        content: text,
      },
    ],
    learning: {
      summary: "Update",
      observation: "Update",
      rationale: "Update",
      confidence: "high",
      evidence: [],
      evidenceUnavailableReason: "Editorial",
      validation: [],
      validationNotRunReason: "Editorial",
    },
  });
  await approve(f, skillId, amended.versionId);
}
/** Adopts the file and syncs its published draft: managed, holding original. */
async function managed(f: Fixture): Promise<string> {
  const adopted = await f.runtime.adoptInstructions(f.project, f.claude);
  const draft = requireValue(adopted.draft);
  await approve(f, draft.skill.id, draft.versionId);
  await f.runtime.sync(f.project);
  return draft.skill.id;
}
/** Managed at v2, so rollback has the original generation to restore. */
async function managedAtV2(f: Fixture): Promise<string> {
  const skillId = await managed(f);
  await publish(f, skillId, v2);
  await f.runtime.sync(f.project);
  return skillId;
}
/** A target Skillplane created, with no adoption: uninstall removes it. */
async function created(f: Fixture): Promise<void> {
  await f.provider.create({
    kind: "instructions",
    slug: "global-agents",
    name: "Global agents",
    description: "User-level agent instructions",
    tags: [],
    visibility: "private",
    instructions: v2,
    assets: [],
    idempotencyKey: "create-global-agents",
  });
  await f.runtime.sync(f.project);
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

describe.skipIf(!posix)("a hard link planted at an instructions target", () => {
  it("is refused by sync, which leaves the linked file alone", async () => {
    const f = fixture();
    const skillId = await managed(f);
    await publish(f, skillId, v2);
    unlinkSync(f.claude);
    linkSync(f.decoy, f.claude);
    const before = outsideState(f);
    await expect(f.runtime.sync(f.project)).rejects.toMatchObject({
      code: "UNSAFE_FILE",
    });
    expect(outsideState(f)).toEqual(before);
    expect(record(f)?.digest).toBe(sha(original));
    expect(await stateOf(f)).toBe("UNSAFE_FILE");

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

  it("is refused by rollback, which leaves the linked file alone", async () => {
    const f = fixture();
    await managedAtV2(f);
    writeFileSync(f.decoy, v2);
    unlinkSync(f.claude);
    linkSync(f.decoy, f.claude);
    const before = outsideState(f);
    expect(() => f.runtime.rollbackInstructions(f.id)).toThrow(
      expect.objectContaining({ code: "UNSAFE_FILE" }),
    );
    expect(outsideState(f)).toEqual(before);

    unlinkSync(f.claude);
    writeFileSync(f.claude, v2);
    f.runtime.rollbackInstructions(f.id);
    expect(readFileSync(f.claude, "utf8")).toBe(original);
    await doctorClean(f);
  });

  it("is refused by uninstall before the saved mode is applied to it", async () => {
    const f = fixture();
    await f.runtime.adoptInstructions(f.project, f.claude);
    // The decoy holds the adopted bytes with another mode, so uninstall would
    // restore the saved mode in place onto whatever inode the path names.
    unlinkSync(f.claude);
    linkSync(f.decoy, f.claude);
    const before = outsideState(f);
    expect(() => f.runtime.uninstallInstructions(f.id)).toThrow(
      expect.objectContaining({ code: "UNSAFE_FILE" }),
    );
    expect(outsideState(f)).toEqual(before);
    expect(statSync(f.decoy).mode & 0o777).toBe(0o644);

    unlinkSync(f.claude);
    writeFileSync(f.claude, original);
    chmodSync(f.claude, 0o600);
    f.runtime.uninstallInstructions(f.id);
    expect(statSync(f.claude).mode & 0o777).toBe(0o640);
    expect(f.runtime.projections.instructions.known(f.id)).toBe(false);
    await doctorClean(f);
  });

  it("is refused at the backup copy uninstall restores from", async () => {
    const f = fixture();
    const adopted = await f.runtime.adoptInstructions(f.project, f.claude);
    const copy = adopted.original.path;
    unlinkSync(f.claude);
    unlinkSync(copy);
    linkSync(f.decoy, copy);
    const before = outsideState(f);
    expect(() => f.runtime.uninstallInstructions(f.id)).toThrow(
      expect.objectContaining({ code: "UNSAFE_FILE" }),
    );
    expect(outsideState(f)).toEqual(before);
    expect(() => lstatSync(f.claude)).toThrow();

    unlinkSync(copy);
    writeFileSync(copy, original);
    f.runtime.uninstallInstructions(f.id);
    expect(readFileSync(f.claude, "utf8")).toBe(original);
    await doctorClean(f);
  });
});

async function stateOf(f: Fixture): Promise<string | undefined> {
  const report = (await f.runtime.doctor(false, f.project)) as {
    instructions: { path: string; state: string }[];
  };
  return report.instructions.find((row) => row.path === f.claude)?.state;
}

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
  before: string | null;
  after: string | null;
}
const cases: Case[] = [
  ...(["before-write", "before-generation", "after-stage", "before-swap"] as const).map(
    (point): Case => ({
      command: "sync",
      point,
      setup: async (f) => {
        const skillId = await managed(f);
        await publish(f, skillId, v2);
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
      await publish(f, skillId, v2);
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
  ...(["after-stage", "before-swap"] as const).map((point): Case => ({
    command: "rollback",
    point,
    setup: async (f) => {
      await managedAtV2(f);
    },
    run: async (f) => f.runtime.rollbackInstructions(f.id),
    before: v2,
    after: original,
  })),
  {
    command: "rollback --force",
    point: "before-backup",
    setup: async (f) => {
      await managedAtV2(f);
      writeFileSync(f.claude, `${v2}edited\n`);
    },
    run: async (f) => f.runtime.rollbackInstructions(f.id, true),
    before: `${v2}edited\n`,
    after: original,
  },
  ...(["after-mark", "before-swap"] as const).map((point): Case => ({
    command: "uninstall (restore)",
    point,
    setup: async (f) => {
      await managedAtV2(f);
    },
    run: async (f) => f.runtime.uninstallInstructions(f.id),
    before: v2,
    after: original,
  })),
  {
    command: "uninstall (restore in place)",
    point: "before-restore-sync",
    setup: async (f) => {
      await f.runtime.adoptInstructions(f.project, f.claude);
      chmodSync(f.claude, 0o600);
    },
    run: async (f) => f.runtime.uninstallInstructions(f.id),
    before: original,
    after: original,
  },
  {
    command: "uninstall (remove)",
    point: "before-unlink",
    setup: created,
    run: async (f) => f.runtime.uninstallInstructions(f.id),
    before: v2,
    after: null,
  },
];

describe.skipIf(!posix)("a directory swapped under an instructions target", () => {
  for (const c of cases)
    for (const kind of kinds)
      it(`refuses ${c.command} at ${c.point} when ${c.dir ? "its generation directory" : "its directory"} becomes ${kind === "symlink" ? "a symlink" : "another directory"}`, async () => {
        const f = fixture(c.command !== "uninstall (remove)");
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
        if (c.before === null) expect(() => lstatSync(real)).toThrow();
        else expect(readFileSync(real, "utf8")).toBe(c.before);

        done.restore();
        noFaults(f);
        await c.run(f);
        if (c.after === null) expect(() => lstatSync(f.claude)).toThrow();
        else expect(readFileSync(f.claude, "utf8")).toBe(c.after);
        expect(temps(f)).toEqual([]);
        expect(f.store.entries("instruction-journal:")).toEqual([]);
        expect(f.store.entries("instruction-uninstall:")).toEqual([]);
        expect(f.store.entries("instruction-cleanup:")).toEqual([]);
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

  it("refuses a sync whose target's generation tree becomes a symlink", async () => {
    const f = fixture();
    const skillId = await managed(f);
    await publish(f, skillId, v2);
    const tree = join(dirname(f.claude), ".skillplane-projections");
    const before = outsideState(f);
    let swapped: ReturnType<typeof swap> | undefined;
    faultAt(f, "before-generation", () => {
      swapped = swap(f, tree, "symlink");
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
  });
});

describe.skipIf(!posix)("a backup directory swapped before its copy is removed", () => {
  it("leaves a same-named file outside when uninstall finishes", async () => {
    const f = fixture();
    await f.runtime.adoptInstructions(f.project, f.claude);
    chmodSync(f.claude, 0o600);
    // The copy uninstall removes once the file holds the original again.
    const name = sha(original).slice(7);
    writeFileSync(join(f.outside, name), original);
    const before = outsideState(f);
    faultAt(f, "before-restore-sync", () => {
      swap(f, f.backup, "symlink");
    });
    f.runtime.uninstallInstructions(f.id);
    expect(outsideState(f)).toEqual(before);
    expect(statSync(f.claude).mode & 0o777).toBe(0o640);
    await doctorClean(f);
  });
});

describe.skipIf(!posix)("recovery through a swapped directory", () => {
  it("keeps a journal whose rename landed until the directory is back", async () => {
    const f = fixture();
    const skillId = await managed(f);
    await publish(f, skillId, v2);
    faultAt(f, "after-rename", () => {
      throw new Error("process stopped");
    });
    await expect(f.runtime.sync(f.project)).rejects.toThrow("process stopped");
    noFaults(f);
    const swapped = swap(f, dirname(f.claude), "directory");
    // Through the empty replacement the landed rename looks absent.
    expect(f.runtime.projections.recover()).toEqual([]);
    expect(f.store.entries("instruction-journal:")).toHaveLength(1);
    swapped.replacementEmpty();

    swapped.restore();
    expect(f.runtime.projections.recover()).toEqual([f.id]);
    expect(record(f)?.digest).toBe(sha(v2));
    expect(await stateOf(f)).toBe("in-sync");
  });

  it("keeps an uninstall marker whose removal did not land until the directory is back", async () => {
    const f = fixture(false);
    await created(f);
    faultAt(f, "before-unlink", () => {
      throw new Error("process stopped");
    });
    expect(() => f.runtime.uninstallInstructions(f.id)).toThrow("process stopped");
    noFaults(f);
    const swapped = swap(f, dirname(f.claude), "directory");
    // Through the empty replacement the removal would look done.
    f.runtime.projections.recover();
    expect(f.store.entries("instruction-uninstall:")).toHaveLength(1);
    expect(f.runtime.projections.instructions.known(f.id)).toBe(true);

    swapped.restore();
    f.runtime.projections.recover();
    expect(f.store.entries("instruction-uninstall:")).toEqual([]);
    expect(record(f)?.digest).toBe(sha(v2));
    f.runtime.uninstallInstructions(f.id);
    expect(() => lstatSync(f.claude)).toThrow();
    await doctorClean(f);
  });

  it("drops an unstaged uninstall whose target became a hard link", async () => {
    const f = fixture();
    await managedAtV2(f);
    faultAt(f, "after-mark", () => {
      throw new Error("process stopped");
    });
    expect(() => f.runtime.uninstallInstructions(f.id)).toThrow("process stopped");
    noFaults(f);
    writeFileSync(f.decoy, v2);
    unlinkSync(f.claude);
    linkSync(f.decoy, f.claude);
    const before = outsideState(f);
    f.runtime.projections.recover();
    expect(f.store.entries("instruction-uninstall:")).toEqual([]);
    expect(record(f)?.digest).toBe(sha(v2));
    expect(outsideState(f)).toEqual(before);
  });
});

describe.skipIf(!posix)("a checked atomic write", () => {
  it("refuses before the rename without unlinking a same-named file in the replacement", () => {
    const f = fixture();
    const dir = join(f.root, "kept");
    mkdirSync(dir, { mode: 0o700 });
    const identity = directoryIdentity(dir);
    let calls = 0;
    let planted = "";
    expect(() =>
      writeAtomic(join(dir, "AGENTS.md"), v2, () => {
        calls += 1;
        if (calls === 3) {
          // The temp file is staged: swap the directory and plant its name.
          planted = requireValue(
            readdirSync(dir).find((name) => name.startsWith(".skillplane-write-")),
          );
          renameSync(dir, `${dir}.moved`);
          symlinkSync(f.outside, dir, "dir");
          writeFileSync(join(f.outside, planted), sentinelText);
        }
        directoryIdentity(dir, identity);
      }),
    ).toThrow(expect.objectContaining({ code: "SYMLINK_FORBIDDEN" }));
    // The pre-rename check refused, and the cleanup checked again.
    expect(calls).toBe(4);
    expect(readFileSync(join(f.outside, planted), "utf8")).toBe(sentinelText);
    expect(readdirSync(`${dir}.moved`)).not.toContain("AGENTS.md");
  });

  it("creates no missing directory once checked", () => {
    const f = fixture();
    const dir = join(f.root, "missing", "kept");
    expect(() => writeAtomic(join(dir, "AGENTS.md"), v2, () => undefined)).toThrow();
    expect(() => lstatSync(join(f.root, "missing"))).toThrow();
  });
});

describe.skipIf(!posix)("a kept generation found in place", () => {
  it("is refused when it came from a swapped-in generation directory", async () => {
    const f = fixture();
    const skillId = await managed(f);
    await publish(f, skillId, v2);
    // The decoy directory already holds the exact bytes sync would keep.
    writeFileSync(join(f.outside, "AGENTS.md"), v2);
    const before = outsideState(f);
    let swapped: ReturnType<typeof swap> | undefined;
    faultAt(f, "before-generation", () => {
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
  });
});

/** Runs act a day and an hour from now, past the recovery hold. */
function later(act: () => void): void {
  vi.useFakeTimers({ toFake: ["Date"] });
  try {
    vi.setSystemTime(Date.now() + 25 * 60 * 60 * 1000);
    act();
  } finally {
    vi.useRealTimers();
  }
}

describe.skipIf(!posix)("recovery is never held for good", () => {
  it("holds a journal whose directory is missing, then rolls it back once the hold has passed", async () => {
    const f = fixture();
    const skillId = await managed(f);
    await publish(f, skillId, v2);
    faultAt(f, "after-rename", () => {
      throw new Error("process stopped");
    });
    await expect(f.runtime.sync(f.project)).rejects.toThrow("process stopped");
    noFaults(f);
    rmSync(dirname(f.claude), { recursive: true, force: true });
    expect(f.runtime.projections.recover()).toEqual([]);
    expect(f.store.entries("instruction-journal:")).toHaveLength(1);
    later(() => {
      expect(f.runtime.projections.recover()).toEqual([]);
    });
    expect(f.store.entries("instruction-journal:")).toEqual([]);
    expect(record(f)?.digest).toBe(sha(original));
    await f.runtime.sync(f.project);
    expect(readFileSync(f.claude, "utf8")).toBe(v2);
    expect(await stateOf(f)).toBe("in-sync");
  });

  it("rolls a journal back through a recreated directory once the hold has passed", async () => {
    const f = fixture();
    const skillId = await managed(f);
    await publish(f, skillId, v2);
    faultAt(f, "after-rename", () => {
      throw new Error("process stopped");
    });
    await expect(f.runtime.sync(f.project)).rejects.toThrow("process stopped");
    noFaults(f);
    const swapped = swap(f, dirname(f.claude), "directory");
    expect(f.runtime.projections.recover()).toEqual([]);
    expect(f.store.entries("instruction-journal:")).toHaveLength(1);
    later(() => {
      expect(f.runtime.projections.recover()).toEqual([]);
    });
    expect(f.store.entries("instruction-journal:")).toEqual([]);
    expect(record(f)?.digest).toBe(sha(original));
    // Nothing was unlinked through the recreated directory.
    expect(
      readdirSync(swapped.moved).some((name) => name.startsWith(".skillplane-")),
    ).toBe(true);
    await f.runtime.sync(f.project);
    expect(readFileSync(f.claude, "utf8")).toBe(v2);
  });
});

describe.skipIf(!posix)("an interrupted restore that already landed", () => {
  it("stays pending while another hard link to the restored file exists", async () => {
    const f = fixture();
    await managedAtV2(f);
    faultAt(f, "after-rename", () => {
      throw new Error("process stopped");
    });
    expect(() => f.runtime.uninstallInstructions(f.id)).toThrow("process stopped");
    noFaults(f);
    const extra = join(f.outside, "extra");
    linkSync(f.claude, extra);
    f.runtime.projections.recover();
    expect(f.store.entries("instruction-uninstall:")).toHaveLength(1);

    unlinkSync(extra);
    expect(f.runtime.projections.recover()).toEqual([f.id]);
    expect(f.runtime.projections.instructions.known(f.id)).toBe(false);
    expect(readFileSync(f.claude, "utf8")).toBe(original);
  });
});

describe.skipIf(!posix)("a backup copy found in place", () => {
  it("is refused when it came from a swapped-in backup directory", async () => {
    const f = fixture();
    await managedAtV2(f);
    const edited = `${v2}edited\n`;
    writeFileSync(f.claude, edited);
    // The decoy directory already holds the exact copy a forced rollback keeps.
    writeFileSync(join(f.outside, sha(edited).slice(7)), edited);
    const before = outsideState(f);
    let swapped: ReturnType<typeof swap> | undefined;
    faultAt(f, "before-backup", () => {
      swapped = swap(f, f.backup, "symlink");
    });
    expect(() => f.runtime.rollbackInstructions(f.id, true)).toThrow(
      expect.objectContaining({ code: "SYMLINK_FORBIDDEN" }),
    );
    expect(outsideState(f)).toEqual(before);
    expect(readFileSync(f.claude, "utf8")).toBe(edited);
    requireValue(swapped).restore();
    noFaults(f);
    f.runtime.rollbackInstructions(f.id, true);
    expect(readFileSync(f.claude, "utf8")).toBe(original);
    expect(readFileSync(join(f.backup, sha(edited).slice(7)), "utf8")).toBe(edited);
  });
});

describe.skipIf(!posix)(
  "recovery never commits through a missing or replaced directory",
  () => {
    it("holds an unfinished removal while the directory is missing", async () => {
      const f = fixture(false);
      await created(f);
      faultAt(f, "before-unlink", () => {
        throw new Error("process stopped");
      });
      expect(() => f.runtime.uninstallInstructions(f.id)).toThrow("process stopped");
      noFaults(f);
      const swapped = swap(f, dirname(f.claude), "directory");
      rmSync(dirname(f.claude), { recursive: true });
      f.runtime.projections.recover();
      expect(f.store.entries("instruction-uninstall:")).toHaveLength(1);
      later(() => f.runtime.projections.recover());
      // Rolled back, never taken as done: the record and its owners stay.
      expect(f.store.entries("instruction-uninstall:")).toEqual([]);
      expect(f.runtime.projections.instructions.known(f.id)).toBe(true);
      mkdirSync(dirname(f.claude));
      swapped.restore();
      expect(readFileSync(f.claude, "utf8")).toBe(v2);
      f.runtime.uninstallInstructions(f.id);
      expect(() => lstatSync(f.claude)).toThrow();
    });

    it("restores no mode through a symlinked directory once the hold has passed", async () => {
      const f = fixture();
      await f.runtime.adoptInstructions(f.project, f.claude);
      chmodSync(f.claude, 0o600);
      faultAt(f, "after-mark", () => {
        throw new Error("process stopped");
      });
      expect(() => f.runtime.uninstallInstructions(f.id)).toThrow("process stopped");
      noFaults(f);
      // The file moves with its directory, which the path now reaches by symlink.
      const moved = `${dirname(f.claude)}.moved`;
      renameSync(dirname(f.claude), moved);
      symlinkSync(moved, dirname(f.claude), "dir");
      later(() => f.runtime.projections.recover());
      expect(f.store.entries("instruction-uninstall:")).toEqual([]);
      expect(statSync(join(moved, "CLAUDE.md")).mode & 0o777).toBe(0o600);
      expect(f.runtime.projections.instructions.adoption(f.id)).toBeDefined();
    });
  },
);

describe.skipIf(!posix)("entries written before directory identities", () => {
  it("retires a journal and drops an uninstall marker that record no directory", async () => {
    const f = fixture();
    await managedAtV2(f);
    faultAt(f, "after-mark", () => {
      throw new Error("process stopped");
    });
    expect(() => f.runtime.uninstallInstructions(f.id)).toThrow("process stopped");
    for (const [key, value] of f.store.entries<Record<string, unknown>>(
      "instruction-uninstall:",
    )) {
      delete value.directory;
      f.store.set(key, value);
    }
    noFaults(f);
    f.runtime.projections.recover();
    expect(f.store.entries("instruction-uninstall:")).toEqual([]);
    expect(f.store.entries("instruction-cleanup:")).toEqual([]);

    await publish(f, requireValue(record(f)).skill.id, `${v2}more\n`);
    faultAt(f, "before-swap", () => {
      throw new Error("process stopped");
    });
    await expect(f.runtime.sync(f.project)).rejects.toThrow("process stopped");
    for (const [key, value] of f.store.entries<Record<string, unknown>>(
      "instruction-journal:",
    )) {
      delete value.directory;
      f.store.set(key, value);
    }
    noFaults(f);
    expect(f.runtime.projections.recover()).toEqual([]);
    expect(f.store.entries("instruction-journal:")).toEqual([]);
    expect(f.store.entries("instruction-cleanup:")).toEqual([]);
    expect(temps(f)).toEqual([]);
    await f.runtime.sync(f.project);
    expect(readFileSync(f.claude, "utf8")).toBe(`${v2}more\n`);
  });
});

describe.skipIf(!posix)("a cleanup entry that records no directory", () => {
  it("unlinks nothing through a symlinked directory", () => {
    const f = fixture();
    const name = ".skillplane-instructions-00000000-0000-4000-8000-000000000001";
    writeFileSync(join(f.outside, name), sentinelText);
    const before = outsideState(f);
    const moved = `${dirname(f.claude)}.moved`;
    renameSync(dirname(f.claude), moved);
    symlinkSync(f.outside, dirname(f.claude), "dir");
    f.store.set("instruction-cleanup:legacy:legacy", {
      temp: join(dirname(f.claude), name),
    });
    f.runtime.projections.recover();
    expect(outsideState(f)).toEqual(before);
    expect(f.store.entries("instruction-cleanup:")).toHaveLength(1);

    unlinkSync(dirname(f.claude));
    renameSync(moved, dirname(f.claude));
    writeFileSync(join(dirname(f.claude), name), "stale\n");
    f.runtime.projections.recover();
    expect(f.store.entries("instruction-cleanup:")).toEqual([]);
    expect(temps(f)).toEqual([]);
  });
});
