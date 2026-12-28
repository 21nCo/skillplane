import type * as NodeFs from "node:fs";
import { afterEach, describe, expect, it, vi } from "vitest";
import { basename, dirname, join } from "node:path";

const events: string[] = [];
const descriptors = new Map<number, string>();
let beforeRename: ((from: string, to: string) => void) | undefined;
let afterRename: ((from: string, to: string) => void) | undefined;
let beforeFsync: ((path: string) => void) | undefined;
let beforeWrite: ((fd: number, path: string) => void) | undefined;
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
    writeFileSync: (...args: Parameters<typeof real.writeFileSync>) => {
      const [file] = args;
      if (typeof file === "number") beforeWrite?.(file, descriptors.get(file) ?? "");
      real.writeFileSync(...args);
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
  beforeRename = afterRename = beforeFsync = beforeWrite = undefined;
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

function moveParentAfterRename(path: string): string {
  const parent = dirname(path);
  const moved = `${parent}.moved`;
  afterRename = (from, to) => {
    if (to !== path) return;
    fs.renameSync(parent, moved);
    fs.mkdirSync(parent);
    fs.writeFileSync(from, foreign);
  };
  return moved;
}

describe.skipIf(process.platform === "win32")("same-file renames", () => {
  it.each([false, true])("refuses the sync and cleans its staged name after interruption (link removed: %s)", async (removeLink) => {
    const f = fixture();
    const skillId = await created(f, original);
    await publish(f.provider, skillId, latest);
    const previous = f.store.get(`instruction:${f.id}`);
    const snapshot = await f.provider.retrieve(skillId);
    linkStagedTo(f.claude);
    const writer = new InstructionProjections(f.store, (point) => {
      if (point === "before-discard") throw new Error("interrupted cleanup");
    });
    expect(() => writer.sync(snapshot, target, f.project)).toThrow(
      expect.objectContaining({ code: "UNSAFE_FILE" }),
    );
    expect(f.store.get(`instruction:${f.id}`)).toEqual(previous);
    expect(f.store.entries(journals)).toEqual([]);
    expect(f.store.entries(cleanups)).toHaveLength(1);
    expect(tempNames(f.claude)).toHaveLength(1);
    if (removeLink) fs.unlinkSync(f.claude);

    expect(new InstructionProjections(f.store).recover()).toEqual([]);
    expect(tempNames(f.claude)).toEqual([]);
    expect(f.store.entries(cleanups)).toEqual([]);
    expect(f.store.get(`instruction:${f.id}`)).toEqual(previous);
    if (removeLink) expect(fs.existsSync(f.claude)).toBe(false);
    else expect(fs.readFileSync(f.claude, "utf8")).toBe(latest);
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

  it("retains cleanup when the remaining link cannot be verified", async () => {
    const f = fixture();
    const skillId = await created(f, original);
    await publish(f.provider, skillId, latest);
    const snapshot = await f.provider.retrieve(skillId);
    linkStagedTo(f.claude);
    const writer = new InstructionProjections(f.store, (point) => {
      if (point === "before-discard") throw new Error("interrupted cleanup");
    });
    expect(() => writer.sync(snapshot, target, f.project)).toThrow(
      expect.objectContaining({ code: "UNSAFE_FILE" }),
    );
    const [key, entry] = requireValue(f.store.entries<{
      temp: string;
      staged: { linked: { birthtimeNs: string } };
    }>(cleanups)[0]);
    entry.staged.linked.birthtimeNs = "0";
    f.store.set(key, entry);
    fs.unlinkSync(f.claude);

    const recovery = new InstructionProjections(f.store);
    expect(recovery.recover()).toEqual([]);
    expect(f.store.get(key)).toEqual(entry);
    expect(fs.readFileSync(entry.temp, "utf8")).toBe(latest);

    fs.renameSync(entry.temp, join(f.root, "previous-stage"));
    fs.writeFileSync(entry.temp, foreign);
    expect(recovery.recover()).toEqual([]);
    expect(f.store.get(key)).toBeUndefined();
    expect(fs.readFileSync(entry.temp, "utf8")).toBe(foreign);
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

it("says a sync replaced the file before its directory check failed", async () => {
  const f = fixture();
  const skillId = await created(f, original);
  await publish(f.provider, skillId, latest);
  const snapshot = await f.provider.retrieve(skillId);
  const moved = moveParentAfterRename(f.claude);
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
  expect(fs.readFileSync(requireValue(tempNames(f.claude)[0]), "utf8")).toBe(foreign);
});

it("says a guarded copy replaced the file before its directory check failed", () => {
  const { claude } = fixture();
  const parent = dirname(claude);
  const expected = directoryIdentity(parent);
  const moved = moveParentAfterRename(claude);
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
  expect(fs.readFileSync(temp.path, "utf8")).toBe(foreign);
});

it("says the uninstall restored the file before its directory check failed", async () => {
  const f = fixture();
  await publish(f.provider, await managed(f), latest);
  await f.runtime.sync(f.project);
  const moved = moveParentAfterRename(f.claude);
  expect(() => new InstructionProjections(f.store).uninstall(f.id)).toThrow(
    expect.objectContaining({
      code: "SYMLINK_FORBIDDEN",
      message: expect.stringMatching(replacedMessage),
    }),
  );
  expect(fs.readFileSync(join(moved, "CLAUDE.md"), "utf8")).toBe(original);
  expect(f.store.entries(uninstalls)).toHaveLength(1);
  expect(fs.readFileSync(requireValue(tempNames(f.claude)[0]), "utf8")).toBe(foreign);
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

it.each(["unchanged", "replaced", "edited"])("cleans an interrupted copy only while the stage is unchanged (%s)", async (state) => {
  const f = fixture();
  const snapshot = await f.provider.retrieve(await created(f, latest, false));
  let staged: string | undefined;
  const failure = new Error("interrupted copy write");
  beforeWrite = (fd, path) => {
    if (!basename(path).startsWith(".skillplane-write-")) return;
    staged = path;
    fs.writeFileSync(fd, "incomplete copy\n");
    if (state === "replaced") {
      fs.renameSync(path, join(f.root, "previous-copy"));
      fs.writeFileSync(path, foreign);
    }
    throw failure;
  };
  const writer = new InstructionProjections(f.store, (point) => {
    if (point === "before-discard" && state === "edited")
      fs.writeFileSync(requireValue(staged), foreign);
  });
  expect(() => writer.sync(snapshot, target, f.project)).toThrow(failure);
  new InstructionProjections(f.store).recover();
  expect(f.store.get(`instruction:${f.id}`)).toBeUndefined();
  expect(f.store.entries(cleanups)).toHaveLength(state === "edited" ? 1 : 0);
  if (state === "unchanged") expect(fs.existsSync(requireValue(staged))).toBe(false);
  else expect(fs.readFileSync(requireValue(staged), "utf8")).toBe(foreign);
});

it.each(["sync", "uninstall"])("recovers an interrupted %s after its temp name was reused", async (operation) => {
  const f = fixture();
  const skillId = operation === "uninstall" ? await managed(f) : await created(f, original);
  await publish(f.provider, skillId, latest);
  if (operation === "uninstall") await f.runtime.sync(f.project);
  const snapshot = await f.provider.retrieve(skillId);
  let reused: string | undefined;
  afterRename = (from, to) => {
    if (to !== f.claude) return;
    reused = from;
    fs.writeFileSync(from, foreign);
  };
  const interrupted = new InstructionProjections(f.store, (point) => {
    if (point === "after-rename") throw new Error("interrupted after rename");
  });
  expect(() => {
    if (operation === "uninstall") interrupted.uninstall(f.id);
    else interrupted.sync(snapshot, target, f.project);
  }).toThrow("interrupted after rename");
  const recovery = new InstructionProjections(f.store);
  expect(recovery.recover()).toEqual([f.id]);
  expect(fs.readFileSync(requireValue(reused), "utf8")).toBe(foreign);
  expect(f.store.entries(uninstalls)).toEqual([]);
  expect(f.store.entries(journals)).toEqual([]);
  if (operation === "uninstall") {
    expect(fs.readFileSync(f.claude, "utf8")).toBe(original);
    expect(recovery.records()).toEqual([]);
    expect(recovery.adoption(f.id)).toBeUndefined();
  } else {
    expect(fs.readFileSync(f.claude, "utf8")).toBe(latest);
    expect(recovery.records()).toEqual([
      expect.objectContaining({ id: f.id, version: snapshot.version }),
    ]);
  }
});

it("preserves a foreign staged name when only the fallback journal update succeeds", async () => {
  const f = fixture();
  const skillId = await created(f, original);
  await publish(f.provider, skillId, latest);
  const previous = f.store.get(`instruction:${f.id}`);
  const snapshot = await f.provider.retrieve(skillId);
  const writer = new InstructionProjections(f.store, (point) => {
    if (point !== "before-swap") return;
    const temp = requireValue(tempNames(f.claude)[0]);
    fs.renameSync(temp, join(f.root, "original-stage"));
    fs.writeFileSync(temp, foreign);
  });
  const remove = f.store.delete.bind(f.store);
  const deleting = vi.spyOn(f.store, "delete").mockImplementation((key) => {
    if (key.startsWith(journals)) throw new Error("journal delete failed");
    remove(key);
  });
  expect(() => writer.sync(snapshot, target, f.project)).toThrow(
    expect.objectContaining({ code: "PROJECTION_CHANGED" }),
  );
  deleting.mockRestore();
  const [, journal] = requireValue(
    f.store.entries<{ file?: unknown; temp: string }>(journals)[0],
  );
  expect(journal.file).toBeUndefined();
  expect(writer.recover()).toEqual([]);
  expect(fs.readFileSync(journal.temp, "utf8")).toBe(foreign);
  expect(f.store.get(`instruction:${f.id}`)).toEqual(previous);
  expect(f.store.entries(journals)).toEqual([]);
});

it("reports an overlapping guarded write before updating the uninstall marker", async () => {
  const f = fixture();
  await publish(f.provider, await managed(f), latest);
  await f.runtime.sync(f.project);
  const writer = new InstructionProjections(f.store, (point) => {
    if (point === "after-mark")
      f.store.set(`${journals}${f.id}:test-event`, { pid: process.pid });
  });
  expect(() => writer.uninstall(f.id)).toThrow(expect.objectContaining({
    code: "RECOVERY_PENDING",
    message: expect.stringContaining(f.claude),
  }));
  expect(fs.readFileSync(f.claude, "utf8")).toBe(latest);
  expect(f.store.entries(uninstalls)).toEqual([]);
  expect(tempNames(f.claude)).toEqual([]);
});

it.each([false, true])(
  "keeps the temp only if both retirement writes fail (%s)",
  async (bothFail) => {
    const f = fixture();
    const skillId = await created(f, original);
    await publish(f.provider, skillId, latest);
    const previous = f.store.get(`instruction:${f.id}`);
    const snapshot = await f.provider.retrieve(skillId);
    const writer = new InstructionProjections(f.store, (point) => {
      if (point === "before-write") fs.writeFileSync(f.claude, "My edits\n");
    });
    const set = f.store.set.bind(f.store);
    let originalJournalWrites = 0;
    const failing = vi.spyOn(f.store, "set").mockImplementation((key, value) => {
      if (key.startsWith(`${cleanups}${f.id}:`))
        throw new Error("cleanup write failed");
      if (key.startsWith(journals) && ++originalJournalWrites > 2 && bothFail)
        throw new Error("journal update failed");
      set(key, value);
    });

    expect(() => writer.sync(snapshot, target, f.project)).toThrow(
      "it was not overwritten",
    );
    failing.mockRestore();
    const [, journal] = requireValue(
      f.store.entries<{ file?: unknown; temp: string }>(journals)[0],
    );
    expect(fs.existsSync(journal.temp)).toBe(bothFail);
    expect(journal.file !== undefined).toBe(bothFail);
    expect(new InstructionProjections(f.store).recover()).toEqual([]);
    expect(f.store.entries(journals)).toEqual([]);
    expect(tempNames(f.claude)).toEqual([]);
    expect(f.store.get(`instruction:${f.id}`)).toEqual(previous);
    expect(fs.readFileSync(f.claude, "utf8")).toBe("My edits\n");
  },
);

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
