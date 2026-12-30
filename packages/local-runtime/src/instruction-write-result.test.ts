import type * as NodeFs from "node:fs";
import { afterEach, describe, expect, it, vi } from "vitest";
import { basename, dirname, join } from "node:path";

const events: string[] = [];
const descriptors = new Map<number, string>();
let beforeRename: ((from: string, to: string) => void) | undefined;
let afterRename: ((from: string, to: string) => void) | undefined;
let beforeFsync: ((path: string) => void) | undefined;
vi.mock("node:fs", async (importOriginal) => {
  const real = await importOriginal<typeof NodeFs>();
  return {
    ...real,
    default: real,
    openSync: (...args: Parameters<typeof real.openSync>) => {
      const fd = real.openSync(...args);
      descriptors.set(fd, String(args[0]));
      return fd;
    },
    fsyncSync: (fd: number) => {
      const path = descriptors.get(fd) ?? String(fd);
      events.push(`fsync ${path}`);
      beforeFsync?.(path);
      real.fsyncSync(fd);
    },
    renameSync: (from: string, to: string) => {
      beforeRename?.(from, to);
      real.renameSync(from, to);
      events.push(`rename ${to}`);
      afterRename?.(from, to);
    },
  };
});

const fs = await vi.importActual<typeof NodeFs>("node:fs");
const { directoryIdentity, writeAtomic } = await import("./files.js");
const { InstructionProjections, requireValue } = await import("./index.js");
const { claudeInstructionFixtures, created, managed, original, publish } =
  await import("./instruction-test-helpers.js");

const fixture = claudeInstructionFixtures("skillplane-write-result-");
const target = { adapter: "claude", scope: "user", artifact: "global-agents" } as const;
const latest = "# Global agents\n\nPrefer small commits.\n";
const journals = "instruction-guarded-journal:";
const cleanups = "instruction-guarded-cleanup:";
const uninstalls = "instruction-uninstall:";
const replacedMessage = /was replaced, but the directory check failed afterwards/;

afterEach(() => {
  beforeRename = afterRename = beforeFsync = undefined;
  events.length = 0;
  descriptors.clear();
  vi.restoreAllMocks();
});

function tempNames(path: string): string[] {
  const parent = dirname(path);
  return fs
    .readdirSync(parent)
    .filter((name) => name.startsWith(".skillplane-instructions-"))
    .map((name) => join(parent, name));
}

function linkStagedTo(path: string): void {
  beforeRename = (from, to) => {
    if (to !== path) return;
    fs.rmSync(to, { force: true });
    fs.linkSync(from, to);
  };
}

const foreign = "A different program's file\n";

const parentStates = ["replaced", "unsearchable", "gone", "a file"] as const;

/** Moves the target's directory away right after the rename. */
function moveParentAfterRename(
  path: string,
  state: (typeof parentStates)[number],
): string {
  const parent = dirname(path);
  const moved = `${parent}.moved`;
  afterRename = (_from, to) => {
    if (to !== path) return;
    fs.renameSync(parent, moved);
    if (state === "replaced") fs.mkdirSync(parent);
    if (state === "unsearchable") fs.mkdirSync(parent, { mode: 0o400 });
    if (state === "a file") fs.writeFileSync(parent, foreign);
  };
  return moved;
}

/** Puts another program's file at the staged name right before the rename. */
function replaceStagedBeforeRename(path: string, as: "file" | "symlink"): void {
  beforeRename = (from, to) => {
    if (to !== path) return;
    const other = join(dirname(path), "other.md");
    fs.writeFileSync(other, foreign);
    fs.rmSync(from);
    if (as === "file") fs.renameSync(other, from);
    else fs.symlinkSync(other, from);
  };
}

describe.skipIf(process.platform === "win32")("same-file renames", () => {
  it("refuses the sync and leaves its staged name to the next recovery", async () => {
    const f = fixture();
    const skillId = await created(f, original);
    await publish(f.provider, skillId, latest);
    const previous = f.store.get(`instruction:${f.id}`);
    const snapshot = await f.provider.retrieve(skillId);
    linkStagedTo(f.claude);
    expect(() =>
      new InstructionProjections(f.store).sync(snapshot, target, f.project),
    ).toThrow(expect.objectContaining({ code: "UNSAFE_FILE" }));
    expect(f.store.get(`instruction:${f.id}`)).toEqual(previous);
    expect(f.store.entries(journals)).toEqual([]);
    expect(f.store.entries(cleanups)).toHaveLength(1);
    expect(tempNames(f.claude)).toHaveLength(1);

    expect(new InstructionProjections(f.store).recover()).toEqual([]);
    expect(tempNames(f.claude)).toEqual([]);
    expect(f.store.entries(cleanups)).toEqual([]);
    expect(f.store.get(`instruction:${f.id}`)).toEqual(previous);
    expect(fs.readFileSync(f.claude, "utf8")).toBe(latest);
  });

  it("refuses an atomic copy and removes its staged name", () => {
    const { claude } = fixture();
    linkStagedTo(claude);
    expect(() => writeAtomic(claude, latest)).toThrow(
      expect.objectContaining({ code: "UNSAFE_FILE" }),
    );
    expect(fs.readdirSync(dirname(claude))).toEqual(["CLAUDE.md"]);
    expect(fs.readFileSync(claude, "utf8")).toBe(latest);
  });

  it("refuses an uninstall restore and preserves the record and backup", async () => {
    const f = fixture();
    await publish(f.provider, await managed(f), latest);
    await f.runtime.sync(f.project);
    const previous = f.store.get(`instruction:${f.id}`);
    const uninstall = new InstructionProjections(f.store);
    linkStagedTo(f.claude);
    expect(() => uninstall.uninstall(f.id)).toThrow(
      expect.objectContaining({ code: "UNSAFE_FILE" }),
    );
    expect(uninstall.recover()).toEqual([]);
    expect(f.store.get(`instruction:${f.id}`)).toEqual(previous);
    expect(uninstall.adoption(f.id)).toBeDefined();
    expect(tempNames(f.claude)).toEqual([]);
    expect(f.store.entries(uninstalls)).toEqual([]);
  });
});

it.each(parentStates)(
  "says a sync replaced the file before its directory check failed (directory %s)",
  async (state) => {
    const f = fixture();
    const skillId = await created(f, original);
    await publish(f.provider, skillId, latest);
    const snapshot = await f.provider.retrieve(skillId);
    const moved = moveParentAfterRename(f.claude, state);
    expect(() =>
      new InstructionProjections(f.store).sync(snapshot, target, f.project),
    ).toThrow(
      expect.objectContaining({
        code: "SYMLINK_FORBIDDEN",
        message: expect.stringMatching(replacedMessage),
      }),
    );
    expect(fs.readFileSync(join(moved, "CLAUDE.md"), "utf8")).toBe(latest);
    expect(f.store.entries(journals)).toHaveLength(1);
  },
);

it.each(parentStates)(
  "says a guarded copy replaced the file before its directory check failed (directory %s)",
  (state) => {
    const { claude } = fixture();
    const parent = dirname(claude);
    const expected = directoryIdentity(parent);
    const moved = moveParentAfterRename(claude, state);
    const temp = { path: join(parent, "staged-copy"), pending: false };
    expect(() =>
      writeAtomic(claude, latest, {
        temp,
        check: () => {
          directoryIdentity(parent, expected);
        },
      }),
    ).toThrow(
      expect.objectContaining({
        code: "SYMLINK_FORBIDDEN",
        message: expect.stringMatching(replacedMessage),
      }),
    );
    expect(temp.pending).toBe(false);
    expect(fs.readFileSync(join(moved, "CLAUDE.md"), "utf8")).toBe(latest);
  },
);

it.each(parentStates)(
  "says the uninstall restored the file before its directory check failed (directory %s)",
  async (state) => {
    const f = fixture();
    await publish(f.provider, await managed(f), latest);
    await f.runtime.sync(f.project);
    const moved = moveParentAfterRename(f.claude, state);
    expect(() => new InstructionProjections(f.store).uninstall(f.id)).toThrow(
      expect.objectContaining({
        code: "SYMLINK_FORBIDDEN",
        message: expect.stringMatching(replacedMessage),
      }),
    );
    expect(fs.readFileSync(join(moved, "CLAUDE.md"), "utf8")).toBe(original);
    expect(f.store.entries(uninstalls)).toHaveLength(1);
  },
);

it.each(["file", "symlink"] as const)(
  "refuses a sync whose staged file was replaced by a %s before the rename",
  async (as) => {
    const f = fixture();
    const skillId = await created(f, original);
    await publish(f.provider, skillId, latest);
    const previous = f.store.get(`instruction:${f.id}`);
    const snapshot = await f.provider.retrieve(skillId);
    replaceStagedBeforeRename(f.claude, as);
    const writer = new InstructionProjections(f.store);
    expect(() => writer.sync(snapshot, target, f.project)).toThrow(
      expect.objectContaining({ code: "PROJECTION_CHANGED" }),
    );
    expect(f.store.get(`instruction:${f.id}`)).toEqual(previous);
    expect(f.store.entries(journals)).toHaveLength(1);
    beforeRename = undefined;
    expect(writer.recover()).toEqual([]);
    expect(f.store.entries(journals)).toEqual([]);
    expect(f.store.get(`instruction:${f.id}`)).toEqual(previous);
    expect(fs.readFileSync(f.claude, "utf8")).toBe(foreign);
  },
);

it("refuses a sync whose staged file was edited before the rename", async () => {
  const f = fixture();
  const skillId = await created(f, original);
  await publish(f.provider, skillId, latest);
  const previous = f.store.get(`instruction:${f.id}`);
  const snapshot = await f.provider.retrieve(skillId);
  beforeRename = (from, to) => {
    if (to === f.claude) fs.writeFileSync(from, foreign);
  };
  const writer = new InstructionProjections(f.store);
  expect(() => writer.sync(snapshot, target, f.project)).toThrow(
    expect.objectContaining({ code: "PROJECTION_CHANGED" }),
  );
  expect(writer.recover()).toEqual([]);
  expect(f.store.get(`instruction:${f.id}`)).toEqual(previous);
});

it("keeps the saved original when the uninstall's staged file was replaced", async () => {
  const f = fixture();
  await publish(f.provider, await managed(f), latest);
  await f.runtime.sync(f.project);
  const previous = f.store.get(`instruction:${f.id}`);
  const writer = new InstructionProjections(f.store);
  const saved = requireValue(writer.adoption(f.id)).original.path;
  replaceStagedBeforeRename(f.claude, "file");
  expect(() => writer.uninstall(f.id)).toThrow(
    expect.objectContaining({ code: "PROJECTION_CHANGED" }),
  );
  beforeRename = undefined;
  expect(writer.recover()).toEqual([]);
  expect(f.store.entries(uninstalls)).toEqual([]);
  expect(f.store.get(`instruction:${f.id}`)).toEqual(previous);
  expect(writer.adoption(f.id)).toBeDefined();
  expect(fs.readFileSync(saved, "utf8")).toBe(original);
  expect(fs.readFileSync(f.claude, "utf8")).toBe(foreign);
});

it.each([".skillplane-write-", ".skillplane-instructions-"])(
  "commits the sync and preserves a different file reusing the %s name",
  async (prefix) => {
    const f = fixture();
    const snapshot = await f.provider.retrieve(await created(f, latest, false));
    let reused: string | undefined;
    afterRename = (from) => {
      if (!basename(from).startsWith(prefix)) return;
      reused = from;
      fs.writeFileSync(from, foreign);
    };
    const writer = new InstructionProjections(f.store);
    const record = writer.sync(snapshot, target, f.project);
    expect(writer.recover()).toEqual([]);
    expect(f.store.get(`instruction:${f.id}`)).toEqual(record);
    expect(fs.readFileSync(f.claude, "utf8")).toBe(latest);
    expect(fs.readFileSync(requireValue(reused), "utf8")).toBe(foreign);
    expect(f.store.entries(journals)).toEqual([]);
    expect(f.store.entries(cleanups)).toEqual([]);
  },
);

it("reports an overlapping guarded write before updating the uninstall marker", async () => {
  const f = fixture();
  await publish(f.provider, await managed(f), latest);
  await f.runtime.sync(f.project);
  const writer = new InstructionProjections(f.store, (point) => {
    if (point === "after-mark")
      f.store.set(`${journals}${f.id}:test-event`, { pid: process.pid });
  });
  expect(() => writer.uninstall(f.id)).toThrow(
    expect.objectContaining({
      code: "RECOVERY_PENDING",
      message: expect.stringContaining(f.claude),
    }),
  );
  expect(fs.readFileSync(f.claude, "utf8")).toBe(latest);
  expect(f.store.entries(uninstalls)).toEqual([]);
  expect(tempNames(f.claude)).toEqual([]);
});

it.skipIf(!process.getuid)(
  "syncs the directories above a new target before journaling, including on retry",
  async () => {
    const f = fixture();
    const skillId = await created(f, latest, false);
    const snapshot = await f.provider.retrieve(skillId);
    const nested = join(f.home, "new", "nested", "AGENTS.md");
    const custom = { ...target, path: nested };
    const writer = new InstructionProjections(f.store);
    const set = f.store.set.bind(f.store);
    vi.spyOn(f.store, "set").mockImplementation((key, value) => {
      if (key.startsWith(journals)) events.push("journal");
      set(key, value);
    });
    const fsyncError = new Error("ancestor fsync failed");
    beforeFsync = (path) => {
      if (path === f.home) throw fsyncError;
    };

    expect(() => writer.sync(snapshot, custom, f.project)).toThrow(fsyncError);
    expect(fs.existsSync(dirname(nested))).toBe(true);
    expect(fs.existsSync(nested)).toBe(false);
    expect(events).not.toContain("journal");
    expect(events).not.toContain(`rename ${nested}`);

    beforeFsync = undefined;
    events.length = 0;
    writer.sync(snapshot, custom, f.project);
    const firstJournal = events.indexOf("journal");
    const chain = [dirname(nested), dirname(dirname(nested)), f.home, f.root];
    expect(firstJournal).toBeGreaterThan(0);
    expect(
      events
        .slice(0, firstJournal)
        .filter((event) => chain.some((path) => event === `fsync ${path}`)),
    ).toEqual(chain.map((path) => `fsync ${path}`));
    expect(events.indexOf(`rename ${nested}`)).toBeGreaterThan(firstJournal);
  },
);

// Root may read every directory.
it.skipIf(!process.getuid?.())(
  "syncs past a directory above the target that this user may not read",
  async () => {
    const f = fixture();
    const skillId = await created(f, latest, false);
    const snapshot = await f.provider.retrieve(skillId);
    const closed = join(f.home, "closed");
    const nested = join(closed, "team", "AGENTS.md");
    fs.mkdirSync(dirname(nested), { recursive: true, mode: 0o700 });
    fs.chmodSync(closed, 0o300);
    const custom = { ...target, path: nested };
    try {
      new InstructionProjections(f.store).sync(snapshot, custom, f.project);
      expect(fs.readFileSync(nested, "utf8")).toBe(latest);
      expect(events).not.toContain(`fsync ${closed}`);
      expect(events).toContain(`fsync ${f.home}`);
    } finally {
      fs.chmodSync(closed, 0o700);
    }
  },
);

it.skipIf(!process.getuid)(
  "syncs the directories above an uninstall's restore before its marker",
  async () => {
    const f = fixture();
    await publish(f.provider, await managed(f), latest);
    await f.runtime.sync(f.project);
    fs.unlinkSync(f.claude);
    const set = f.store.set.bind(f.store);
    vi.spyOn(f.store, "set").mockImplementation((key, value) => {
      if (key.startsWith(uninstalls)) events.push("marker");
      set(key, value);
    });
    events.length = 0;
    new InstructionProjections(f.store).uninstall(f.id);
    const above = events.indexOf(`fsync ${dirname(dirname(f.claude))}`);
    expect(above).toBeGreaterThanOrEqual(0);
    expect(events.indexOf("marker")).toBeGreaterThan(above);
    expect(fs.readFileSync(f.claude, "utf8")).toBe(original);
  },
);

it("fences older writes to the same target until the guarded journal is recovered", async () => {
  const f = fixture();
  const skillId = await created(f, latest, false);
  const snapshot = await f.provider.retrieve(skillId);
  const stopped = new InstructionProjections(f.store, (point) => {
    if (point === "after-rename") throw new Error("interrupted write");
  });
  const oldInsert = f
    .reopen()
    .db.prepare("INSERT INTO kv (key, value) VALUES (?, '{}')");
  expect(() => stopped.sync(snapshot, target, f.project)).toThrow("interrupted write");
  const other = InstructionProjections.id(f.codex);
  for (const key of [`${uninstalls}${f.id}`, `instruction-journal:${f.id}:test-event`])
    expect(() => oldInsert.run(key)).toThrow("RECOVERY_PENDING");
  const unrelated = [
    `${uninstalls}${other}`,
    `instruction-journal:${other}:test-event`,
  ];
  for (const key of unrelated) expect(oldInsert.run(key).changes).toBe(1);
  for (const key of unrelated) f.store.delete(key);

  expect(new InstructionProjections(f.store).recover()).toEqual([f.id]);
  for (const key of [`${uninstalls}${f.id}`, `instruction-journal:${f.id}:test-event`])
    expect(oldInsert.run(key).changes).toBe(1);
});
