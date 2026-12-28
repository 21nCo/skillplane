import {
  chmodSync,
  existsSync,
  linkSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { requireValue, type InstructionRecord, type ProjectionFault } from "./index.js";
import type * as Files from "./files.js";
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

// Another program of the same user replaces the file or the directory an
// uninstall checked, or the uninstall stops half-way. The links are POSIX here;
// Windows targets are out of scope.
const posix = process.platform !== "win32";
const hooks = vi.hoisted(() => ({
  directoryChecked: undefined as ((path: string) => void) | undefined,
}));
vi.mock("./files.js", async (importOriginal) => {
  const files = await importOriginal<typeof Files>();
  const safeDirectory: typeof files.safeDirectory = (path, create) => {
    const checked = files.safeDirectory(path, create);
    hooks.directoryChecked?.(checked);
    return checked;
  };
  return { ...files, safeDirectory };
});
afterEach(() => {
  hooks.directoryChecked = undefined;
});

const v2 = "# Global agents\n\nPrefer small commits.\n";
const create = claudeInstructionFixtures("skillplane-uninstall-");
function fixture() {
  const f = create();
  const outside = join(f.root, "outside");
  mkdirSync(outside, { mode: 0o700 });
  const linked = join(outside, "linked");
  writeFileSync(linked, original);
  chmodSync(linked, 0o644);
  return { ...f, outside, linked, dir: dirname(f.claude) };
}
type Fixture = ReturnType<typeof fixture>;

/** An adopted file Skillplane has updated since: uninstall restores the original. */
async function updated(f: Fixture): Promise<void> {
  await publish(f.provider, await managed(f), v2);
  await f.runtime.sync(f.project);
}
/** An adopted file that still holds the original: uninstall restores its mode. */
async function adopted(f: Fixture): Promise<void> {
  await f.runtime.adoptInstructions(f.project, f.claude);
  chmodSync(f.claude, 0o600);
}
/** A file Skillplane created: uninstall removes it. */
async function created(f: Fixture): Promise<void> {
  unlinkSync(f.claude);
  await f.provider.create({
    kind: "instructions",
    slug: "global-agents",
    name: "Global agents",
    description: "",
    tags: [],
    visibility: "private",
    instructions: v2,
    assets: [],
    idempotencyKey: "create",
  });
  await f.runtime.sync(f.project);
}

const uninstall = (f: Fixture, force = false) =>
  f.runtime.uninstallInstructions(f.id, force);
const recover = (f: Fixture) => f.runtime.projections.recover();
const refusal = (code: string): unknown => expect.objectContaining({ code });
const markers = (f: Fixture) =>
  f.store.entries<Record<string, unknown>>("instruction-uninstall:");
const cleanups = (f: Fixture) => f.store.entries("instruction-guarded-cleanup:");
const temps = (dir: string) =>
  readdirSync(dir).filter((name) => name.startsWith(".skillplane-instructions-"));
/** What a target keeps until its uninstall is certain. */
const ownership = (f: Fixture) => ({
  record: f.store.get<InstructionRecord>(`instruction:${f.id}`),
  adoption: f.runtime.projections.instructions.adoption(f.id),
  owners: f.runtime.projections.instructions.owners(f.id),
  backups: existsSync(f.backup) ? readdirSync(f.backup) : [],
});
/** Stops an uninstall at point, after act, as a killed process would. */
function stopAt(f: Fixture, point: ProjectionFault, act?: () => void, force = false) {
  const resume = faultAt(f, point, () => {
    act?.();
    throw new Error("process stopped");
  });
  expect(() => uninstall(f, force)).toThrow("process stopped");
  resume();
  expect(markers(f)).toHaveLength(1);
}
/** Turns the marker into one written before markers recorded a directory. */
function makeOld(f: Fixture): void {
  const [[key, marker]] = markers(f);
  delete marker.directory;
  f.store.set(key, marker);
}
function expectUninstalled(f: Fixture, bytes: string | null): void {
  expect(existsSync(f.claude) ? readFileSync(f.claude, "utf8") : null).toBe(bytes);
  if (bytes !== null) expect(statSync(f.claude).mode & 0o777).toBe(0o640);
  expect(ownership(f)).toMatchObject({ record: undefined, adoption: undefined });
  expect(ownership(f).owners).toEqual([]);
  if (existsSync(f.dir)) expect(temps(f.dir)).toEqual([]);
  expect(markers(f)).toEqual([]);
  expect(cleanups(f)).toEqual([]);
}

interface Case {
  point: ProjectionFault;
  setup: (f: Fixture) => Promise<void>;
  before: string;
  after: string | null;
}
const cases: Case[] = [
  { point: "after-mark", setup: updated, before: v2, after: original },
  { point: "before-swap", setup: updated, before: v2, after: original },
  { point: "before-restore-sync", setup: adopted, before: original, after: original },
  { point: "before-unlink", setup: created, before: v2, after: null },
];
const kinds: Swap[] = ["symlink", "directory"];

describe.skipIf(!posix)("a directory replaced during an uninstall", () => {
  for (const { point, setup, before, after } of cases)
    it.each(kinds)(`is refused at ${point} when it becomes a %s`, async (kind) => {
      const f = fixture();
      await setup(f);
      const kept = ownership(f);
      const mode = statSync(f.claude).mode;
      let swapped: ReturnType<typeof swap> | undefined;
      let replacement: ReturnType<typeof outsideState> | undefined;
      const resume = faultAt(f, point, () => {
        swapped = swap(f, f.dir, kind);
        // The bytes the checks saw, so only the directory tells them apart.
        writeFileSync(f.claude, before);
        replacement = outsideState({ outside: f.dir });
      });
      expect(() => uninstall(f)).toThrow(refusal("SYMLINK_FORBIDDEN"));
      expect(outsideState({ outside: f.dir })).toEqual(replacement);
      const { moved, restore } = requireValue(swapped);
      expect(readFileSync(join(moved, "CLAUDE.md"), "utf8")).toBe(before);
      expect(statSync(join(moved, "CLAUDE.md")).mode).toBe(mode);

      restore();
      resume();
      expect(ownership(f)).toEqual(kept);
      uninstall(f);
      expectUninstalled(f, after);
    });

  it("is refused when a restore's directory disappears before it is identified", async () => {
    const f = fixture();
    await adopted(f);
    const moved = `${f.dir}.moved`;
    hooks.directoryChecked = (path) => {
      if (path === f.dir) renameSync(f.dir, moved);
    };
    expect(() => uninstall(f)).toThrow(refusal("PROJECTION_CHANGED"));
    expect(markers(f)).toEqual([]);
    hooks.directoryChecked = undefined;
    renameSync(moved, f.dir);
    uninstall(f);
    expectUninstalled(f, original);
  });
});

describe.skipIf(!posix)("a target replaced during an uninstall", () => {
  it.each(["directory", "file"])("keeps a symlink where no %s was", async (absent) => {
    const f = fixture();
    await created(f);
    rmSync(absent === "file" ? f.claude : f.dir, { recursive: true });
    const { record, owners } = ownership(f);
    const resume = faultAt(f, "after-mark", () => {
      if (absent === "directory") mkdirSync(f.dir);
      symlinkSync(f.linked, f.claude);
    });
    expect(() => uninstall(f)).toThrow(
      refusal(absent === "file" ? "PROJECTION_CHANGED" : "SYMLINK_FORBIDDEN"),
    );
    resume();
    expect(lstatSync(f.claude).isSymbolicLink()).toBe(true);
    expect(ownership(f)).toMatchObject({ record, owners });
  });

  for (const { point, setup, after } of cases.slice(1))
    it(`keeps a file put there at ${point}`, async () => {
      const f = fixture();
      await setup(f);
      const kept = ownership(f);
      const mine = "# Someone else's file\n";
      const resume = faultAt(f, point, () => {
        writeFileSync(join(f.dir, "mine"), mine);
        renameSync(join(f.dir, "mine"), f.claude);
      });
      expect(() => uninstall(f)).toThrow(refusal("PROJECTION_CHANGED"));
      resume();
      expect(readFileSync(f.claude, "utf8")).toBe(mine);
      expect(ownership(f)).toEqual(kept);
      expect(temps(f.dir)).toEqual([]);
      expect(() => uninstall(f)).toThrow(refusal("PROJECTION_DIVERGED"));
      uninstall(f, true);
      expectUninstalled(f, after);
    });

  for (const { point, setup, before, after } of cases.slice(1))
    it(`keeps another file with the same bytes put there at ${point}`, async () => {
      const f = fixture();
      await setup(f);
      const kept = ownership(f);
      const mine = join(f.dir, "mine");
      writeFileSync(mine, before, { mode: statSync(f.claude).mode & 0o777 });
      const { ino, mode } = statSync(mine);
      const resume = faultAt(f, point, () => {
        renameSync(mine, f.claude);
      });
      expect(() => uninstall(f)).toThrow(refusal("PROJECTION_CHANGED"));
      resume();
      expect(statSync(f.claude)).toMatchObject({ ino, mode });
      expect(readFileSync(f.claude, "utf8")).toBe(before);
      expect(ownership(f)).toEqual(kept);
      expect(temps(f.dir)).toEqual([]);
      uninstall(f);
      expectUninstalled(f, after);
    });

  it.each([
    { change: "edited", bytes: "# Not the original\n", replace: false },
    { change: "replaced", bytes: "# Not the original\n", replace: true },
    { change: "replaced by a copy", bytes: original, replace: true },
  ])(
    "never restores from a staged file that was $change",
    async ({ bytes, replace }) => {
      const f = fixture();
      await updated(f);
      const kept = ownership(f);
      const { ino } = statSync(f.claude);
      let staged = "";
      let found = 0;
      const resume = faultAt(f, "before-swap", () => {
        staged = join(f.dir, requireValue(temps(f.dir)[0]));
        const path = replace ? join(f.dir, "mine") : staged;
        writeFileSync(path, bytes);
        if (replace) found = statSync(path).ino;
        if (replace) renameSync(path, staged);
      });
      let message = "";
      expect(() => {
        try {
          uninstall(f);
        } catch (error) {
          message = String(error);
          throw error;
        }
      }).toThrow(refusal("PROJECTION_CHANGED"));
      resume();
      // The file found in place of the staged one is named and left there.
      expect(staged).not.toBe("");
      expect(message).toContain(staged);
      expect(temps(f.dir).map((name) => join(f.dir, name))).toEqual([staged]);
      expect(readFileSync(staged, "utf8")).toBe(bytes);
      if (replace) expect(statSync(staged).ino).toBe(found);
      expect(readFileSync(f.claude, "utf8")).toBe(v2);
      expect(statSync(f.claude).ino).toBe(ino);
      expect(ownership(f)).toEqual(kept);
      expect(markers(f)).toEqual([]);
      unlinkSync(staged);
      uninstall(f);
      expectUninstalled(f, original);
    },
  );
});

describe.skipIf(!posix)("a hard link an uninstall would use", () => {
  it.each(["target", "saved original"])("is refused at the %s", async (at) => {
    const f = fixture();
    await adopted(f);
    unlinkSync(f.claude);
    const path = at === "target" ? f.claude : join(f.backup, sha(original).slice(7));
    rmSync(path, { force: true });
    linkSync(f.linked, path);
    const before = outsideState(f);
    expect(() => uninstall(f)).toThrow(refusal("UNSAFE_FILE"));
    expect(outsideState(f)).toEqual(before);
    expect(ownership(f).adoption).toBeDefined();

    unlinkSync(path);
    writeFileSync(path, original);
    uninstall(f);
    expectUninstalled(f, original);
    expect(outsideState(f)).toEqual(before);
  });
});

describe.skipIf(!posix)("recovery of an interrupted uninstall", () => {
  it("keeps everything while an empty directory replaces the checked one", async () => {
    const f = fixture();
    await created(f);
    stopAt(f, "before-unlink");
    const { record, owners } = ownership(f);
    const { restore } = swap(f, f.dir, "directory");
    expect(recover(f)).toEqual([]);
    expect(markers(f)).toHaveLength(1);
    expect(ownership(f)).toMatchObject({ record, owners });

    restore();
    expect(recover(f)).toEqual([]);
    expect(markers(f)).toEqual([]);
    expect(readFileSync(f.claude, "utf8")).toBe(v2);
    uninstall(f);
    expectUninstalled(f, null);
  });

  it.each([
    { landed: "removal", setup: created, point: "before-unlink", after: null },
    { landed: "restore", setup: updated, point: "after-rename", after: original },
  ] as const)(
    "keeps everything when the directory is replaced before a $landed is synced",
    async ({ setup, point, after }) => {
      const f = fixture();
      await setup(f);
      stopAt(f, point, () => {
        if (after === null) unlinkSync(f.claude);
      });
      const kept = ownership(f);
      let swapped: ReturnType<typeof swap> | undefined;
      const resume = faultAt(f, "before-recover-sync", () => {
        swapped = swap(f, f.dir, "directory");
      });
      expect(recover(f)).toEqual([]);
      expect(markers(f)).toHaveLength(1);
      requireValue(swapped).replacementEmpty();
      requireValue(swapped).restore();
      expect(ownership(f)).toEqual(kept);

      resume();
      expect(recover(f)).toEqual([f.id]);
      expectUninstalled(f, after);
    },
  );

  it("keeps a file that comes back before a removal is confirmed", async () => {
    const f = fixture();
    await created(f);
    stopAt(f, "before-unlink", () => {
      unlinkSync(f.claude);
    });
    const { record, owners } = ownership(f);
    const resume = faultAt(f, "before-recover-sync", () => {
      writeFileSync(f.claude, v2, { mode: 0o600 });
    });
    expect(recover(f)).toEqual([]);
    expect(ownership(f)).toMatchObject({ record, owners });
    resume();
    expect(recover(f)).toEqual([]);
    expect(markers(f)).toEqual([]);
    expect(readFileSync(f.claude, "utf8")).toBe(v2);
    expect(ownership(f)).toMatchObject({ record, owners });
    uninstall(f);
    expectUninstalled(f, null);
  });

  it("completes one whose absent directory is still absent", async () => {
    const f = fixture();
    await created(f);
    rmSync(f.dir, { recursive: true });
    stopAt(f, "after-mark");
    expect(markers(f)[0]?.[1]).toMatchObject({ directory: null });
    expect(recover(f)).toEqual([f.id]);
    expect(existsSync(f.dir)).toBe(false);
    expectUninstalled(f, null);
  });

  it.each(["nothing", "a symlink"])(
    "drops one whose absent directory is back with %s at the target",
    async (target) => {
      const f = fixture();
      await created(f);
      rmSync(f.dir, { recursive: true });
      const kept = ownership(f);
      stopAt(f, "after-mark");
      mkdirSync(f.dir);
      if (target === "a symlink") symlinkSync(f.linked, f.claude);
      const before = outsideState(f);
      expect(recover(f)).toEqual([]);
      expect(markers(f)).toEqual([]);
      expect(ownership(f)).toEqual(kept);
      expect(outsideState(f)).toEqual(before);
      if (target === "a symlink") {
        expect(() => uninstall(f)).toThrow(refusal("PROJECTION_DIVERGED"));
        expect(lstatSync(f.claude).isSymbolicLink()).toBe(true);
        unlinkSync(f.claude);
      }
      uninstall(f);
      expectUninstalled(f, null);
    },
  );

  it("keeps one whose absent directory is a symlink now", async () => {
    const f = fixture();
    await created(f);
    rmSync(f.dir, { recursive: true });
    stopAt(f, "after-mark");
    const kept = ownership(f);
    symlinkSync(f.outside, f.dir, "dir");
    const before = outsideState(f);
    expect(recover(f)).toEqual([]);
    expect(markers(f)).toHaveLength(1);
    expect(ownership(f)).toEqual(kept);
    expect(outsideState(f)).toEqual(before);

    unlinkSync(f.dir);
    expect(recover(f)).toEqual([f.id]);
    expectUninstalled(f, null);
  });

  it("takes a hard link to another file for neither a restore nor a removal", async () => {
    const f = fixture();
    await updated(f);
    stopAt(f, "after-mark");
    unlinkSync(f.claude);
    linkSync(f.linked, f.claude);
    const before = outsideState(f);
    const kept = ownership(f);
    expect(recover(f)).toEqual([]);
    expect(markers(f)).toEqual([]);
    expect(ownership(f)).toEqual(kept);
    expect(outsideState(f)).toEqual(before);
  });

  it("waits while the restored file has another hard link", async () => {
    const f = fixture();
    await updated(f);
    stopAt(f, "after-rename");
    const extra = join(f.outside, "extra");
    linkSync(f.claude, extra);
    expect(recover(f)).toEqual([]);
    expect(markers(f)).toHaveLength(1);
    unlinkSync(extra);
    expect(recover(f)).toEqual([f.id]);
    expectUninstalled(f, original);
  });
});

describe("a marker from before directories were recorded", () => {
  const busy = expect.objectContaining({
    code: "PROJECTION_BUSY",
    message: expect.stringContaining("run uninstall again") as unknown,
  }) as unknown;

  it("keeps an absent target's ownership until a new uninstall completes", async () => {
    const f = fixture();
    await created(f);
    stopAt(f, "before-unlink", () => {
      unlinkSync(f.claude);
    });
    makeOld(f);
    const kept = ownership(f);
    const { instructions } = f.runtime.projections;
    expect(recover(f)).toEqual([]);
    await expect(f.runtime.sync(f.project)).rejects.toEqual(busy);
    expect(() => instructions.rollback(f.id)).toThrow(busy as Error);
    expect(() =>
      instructions.adopt({
        path: f.claude,
        project: f.project,
        artifact: "global-agents",
        validated: null,
      }),
    ).toThrow(busy as Error);
    expect(existsSync(f.claude)).toBe(false);
    expect(ownership(f)).toEqual(kept);

    // One that is refused leaves the marker, so sync still refuses.
    let swapped: ReturnType<typeof swap> | undefined;
    const resume = faultAt(f, "after-mark", () => {
      swapped = swap(f, f.dir, "directory");
    });
    expect(() => uninstall(f)).toThrow(refusal("SYMLINK_FORBIDDEN"));
    requireValue(swapped).restore();
    resume();
    await expect(f.runtime.sync(f.project)).rejects.toEqual(busy);

    uninstall(f);
    expectUninstalled(f, null);
    await f.runtime.sync(f.project);
    expect(existsSync(f.claude)).toBe(false);
  });

  it("is put back when the uninstall that replaced it stops too", async () => {
    const f = fixture();
    await updated(f);
    stopAt(f, "after-mark");
    unlinkSync(f.claude);
    makeOld(f);
    const old = markers(f);
    const kept = ownership(f);
    stopAt(f, "after-mark");
    expect(markers(f)).not.toEqual(old);
    expect(recover(f)).toEqual([]);
    expect(markers(f)).toEqual(old);
    await expect(f.runtime.sync(f.project)).rejects.toEqual(busy);
    expect(existsSync(f.claude)).toBe(false);
    expect(ownership(f)).toEqual(kept);

    uninstall(f);
    expectUninstalled(f, original);
  });

  it("does not take the file it restored for a hand edit", async () => {
    const f = fixture();
    await updated(f);
    stopAt(f, "after-rename");
    makeOld(f);
    expect(recover(f)).toEqual([]);
    writeFileSync(f.claude, `${original}edited\n`);
    expect(() => uninstall(f)).toThrow(refusal("PROJECTION_DIVERGED"));
    expect(markers(f)).toHaveLength(1);

    writeFileSync(f.claude, original);
    expect(uninstall(f).backup).toBeNull();
    expectUninstalled(f, original);
    expect(ownership(f).backups).toEqual([]);
  });

  it("keeps the forced backup that shares the original's copy", async () => {
    const f = fixture();
    await updated(f);
    writeFileSync(f.claude, original);
    stopAt(f, "after-mark", undefined, true);
    makeOld(f);
    uninstall(f);
    expectUninstalled(f, original);
    expect(ownership(f).backups).toEqual([sha(original).slice(7)]);
  });

  it("is dropped with its temp file while the target is still the managed file", async () => {
    const f = fixture();
    await updated(f);
    stopAt(f, "before-swap");
    expect(temps(f.dir)).toHaveLength(1);
    makeOld(f);
    const kept = ownership(f);
    expect(recover(f)).toEqual([]);
    expect(markers(f)).toEqual([]);
    expect(cleanups(f)).toEqual([]);
    expect(temps(f.dir)).toEqual([]);
    expect(ownership(f)).toEqual(kept);
    await f.runtime.sync(f.project);
    expect(readFileSync(f.claude, "utf8")).toBe(v2);
  });
});
