import { chmodSync, writeFileSync } from "node:fs";
import type * as NodeFs from "node:fs";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

// Every fsync, rename and removal, in order, so a test can prove what was
// durable before a commit, a replacement or a deletion.
const events: string[] = [];
const descriptors = new Map<number, string>();
vi.mock("node:fs", async (importOriginal) => {
  const real = await importOriginal<typeof NodeFs>();
  return {
    ...real,
    default: real,
    openSync: (...args: Parameters<typeof real.openSync>) => {
      events.push(`open ${String(args[0])}`);
      const fd = real.openSync(...args);
      descriptors.set(fd, String(args[0]));
      return fd;
    },
    fsyncSync: (fd: number) => {
      events.push(`fsync ${descriptors.get(fd) ?? fd}`);
      real.fsyncSync(fd);
    },
    renameSync: (from: string, to: string) => {
      events.push(`rename ${to}`);
      real.renameSync(from, to);
    },
    unlinkSync: (path: string) => {
      events.push(`unlink ${path}`);
      real.unlinkSync(path);
    },
    rmSync: (path: string, options?: Parameters<typeof real.rmSync>[1]) => {
      events.push(`rm ${path}`);
      real.rmSync(path, options);
    },
  };
});
const { Projections, requireValue } = await import("./index.js");
const { approve, claudeInstructionFixtures, original, publish, sha } =
  await import("./instruction-test-helpers.js");

const v2 = "# Global agents\n\nPrefer small commits.\n";
const createFixture = claudeInstructionFixtures("skillplane-durable-");
afterEach(() => vi.restoreAllMocks());

function fixture() {
  const f = createFixture();
  const instructions = dirname(f.generations);
  // The backup directory chain, from the target's directory down.
  const chain = [
    dirname(f.claude),
    dirname(instructions),
    instructions,
    f.generations,
    f.backup,
  ];
  return { ...f, chain };
}
type Fixture = ReturnType<typeof fixture>;

/** Adopts, publishes and syncs, then syncs v2 so the record is not the original. */
async function managedAtV2(f: Fixture) {
  const adopted = await f.runtime.adoptInstructions(f.project, f.claude);
  const draft = requireValue(adopted.draft);
  await approve(f.provider, draft.skill.id, draft.versionId);
  await f.runtime.sync(f.project);
  await publish(f.provider, draft.skill.id, v2);
  await f.runtime.sync(f.project);
}
/** Asserts each event occurred, in this order. */
function ordered(...expected: string[]): void {
  let from = 0;
  for (const event of expected) {
    const at = events.indexOf(event, from);
    expect(
      at,
      `${event} after ${expected[expected.indexOf(event) - 1] ?? "start"}`,
    ).toBeGreaterThanOrEqual(0);
    from = at + 1;
  }
}

/** Asserts every directory was synced before the event first occurred. */
function syncedBefore(directories: string[], event: string): void {
  const at = events.indexOf(event);
  expect(at).toBeGreaterThan(0);
  for (const directory of directories)
    expect(events.slice(0, at)).toContain(`fsync ${directory}`);
}

it("syncs the generation directory chain before replacing the target", async () => {
  const f = fixture();
  const adopted = await f.runtime.adoptInstructions(f.project, f.claude);
  const draft = requireValue(adopted.draft);
  await approve(f.provider, draft.skill.id, draft.versionId);
  await f.runtime.sync(f.project);
  await publish(f.provider, draft.skill.id, v2);
  const { version } = await f.provider.retrieve(draft.skill.id);
  const generation = join(f.generations, encodeURIComponent(version.id));

  events.length = 0;
  await f.runtime.sync(f.project);
  syncedBefore([...f.chain.slice(0, -1), generation], `rename ${f.claude}`);
});

describe("a backup is durable before anything relies on it", () => {
  it("syncs the whole new backup chain before an adoption commits", async () => {
    const f = fixture();
    events.length = 0;
    const set = f.store.set.bind(f.store);
    vi.spyOn(f.store, "set").mockImplementation((key, value) => {
      events.push(`set ${key}`);
      set(key, value);
    });
    await f.runtime.adoptInstructions(f.project, f.claude);
    const registered = events.find((event) =>
      event.startsWith("set instruction-guarded-cleanup:"),
    );
    const staged = events.find((event) =>
      event.startsWith(`open ${f.backup}/.skillplane-write-`),
    );
    ordered(requireValue(registered), requireValue(staged));
    syncedBefore(f.chain, `set instruction-adoption:${f.id}`);
  });

  it("syncs the edited file's backup chain before a forced rollback or uninstall replaces it", async () => {
    const f = fixture();
    await managedAtV2(f);
    writeFileSync(f.claude, `${v2}edited\n`);
    events.length = 0;
    f.runtime.rollbackInstructions(f.id, true);
    syncedBefore(f.chain, `rename ${f.claude}`);

    writeFileSync(f.claude, `${v2}edited again\n`);
    events.length = 0;
    f.runtime.uninstallInstructions(f.id, true);
    syncedBefore(f.chain, `rename ${f.claude}`);
  });
});

describe("the original backup goes only once the restored file is durable", () => {
  it("syncs file data, mode and directory before deleting the backup of a file already holding the original", async () => {
    const f = fixture();
    await f.runtime.adoptInstructions(f.project, f.claude);
    chmodSync(f.claude, 0o600);
    events.length = 0;
    f.runtime.uninstallInstructions(f.id);
    ordered(
      `fsync ${f.claude}`,
      `fsync ${dirname(f.claude)}`,
      `rm ${join(f.backup, sha(original).slice(7))}`,
    );
  });

  it("syncs file data, mode and directory before recovery deletes the backup", async () => {
    const f = fixture();
    await f.runtime.adoptInstructions(f.project, f.claude);
    const stopped = new Projections(f.store, (point) => {
      if (point === "after-mark") throw new Error("process stopped");
    });
    expect(() => stopped.instructions.uninstall(f.id)).toThrow("process stopped");
    events.length = 0;
    expect(f.runtime.projections.recover()).toEqual([f.id]);
    ordered(
      `fsync ${f.claude}`,
      `fsync ${dirname(f.claude)}`,
      `rm ${join(f.backup, sha(original).slice(7))}`,
    );
  });
});
