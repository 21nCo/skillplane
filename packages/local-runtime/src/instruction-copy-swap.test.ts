import type * as NodeFs from "node:fs";
import { basename, dirname, join } from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";

// Called once with the path of the first staged copy, right after its temp
// file is written and closed and before the check that precedes its rename.
const hook = vi.hoisted(() => ({
  staged: undefined as ((temp: string) => void) | undefined,
}));
vi.mock("node:fs", async (importOriginal) => {
  const real = await importOriginal<typeof NodeFs>();
  const copies = new Map<number, string>();
  return {
    ...real,
    default: real,
    openSync: (...args: Parameters<typeof real.openSync>) => {
      const fd = real.openSync(...args);
      const path = String(args[0]);
      if (basename(path).startsWith(".skillplane-write-")) copies.set(fd, path);
      return fd;
    },
    closeSync: (fd: number) => {
      real.closeSync(fd);
      const temp = copies.get(fd);
      copies.delete(fd);
      const { staged } = hook;
      if (!temp || !staged) return;
      hook.staged = undefined;
      staged(temp);
    },
  };
});
const fs = await import("node:fs");
const { requireValue } = await import("./index.js");
const { claudeInstructionFixtures, managed, original, outsideState, publish, swap } =
  await import("./instruction-test-helpers.js");

const v2 = "# Global agents\n\nPrefer small commits.\n";
const createFixture = claudeInstructionFixtures("skillplane-copy-swap-");
type Fixture = ReturnType<typeof createFixture>;
beforeEach(() => {
  hook.staged = undefined;
});

const temps = (dir: string) =>
  fs.readdirSync(dir).filter((name) => name.startsWith(".skillplane-write-"));
const cleanups = (f: Fixture) => f.store.entries("instruction-guarded-cleanup:");

const copies = [
  {
    name: "generation copy of a sync",
    prepare: async (f: Fixture) => {
      const skillId = await managed(f);
      await publish(f.provider, skillId, v2);
      const { version } = await f.provider.retrieve(skillId);
      return join(f.generations, encodeURIComponent(version.id));
    },
    run: (f: Fixture) => f.runtime.sync(f.project),
    after: v2,
  },
  {
    name: "backup copy of an adoption",
    prepare: (f: Fixture) => Promise.resolve(f.backup),
    run: (f: Fixture) => f.runtime.adoptInstructions(f.project, f.claude),
    after: original,
  },
];

// Symlinks are POSIX here; Windows targets are out of scope.
describe.skipIf(process.platform === "win32")(
  "a directory swapped under a staged copy",
  () => {
    for (const { name, prepare, run, after } of copies)
      it.each(["symlink", "directory"] as const)(
        `leaves the temp file of the ${name} to the next run when a %s replaces it`,
        async (kind) => {
          const fixture = createFixture();
          const f = { ...fixture, outside: join(fixture.root, "outside") };
          const dir = await prepare(f);
          fs.mkdirSync(f.outside);
          fs.writeFileSync(
            join(f.outside, "sentinel"),
            "sentinel: not Skillplane's file\n",
          );
          const before = outsideState(f);

          let stagedIn: string | undefined;
          let swapped: ReturnType<typeof swap> | undefined;
          hook.staged = (temp) => {
            stagedIn = dirname(temp);
            swapped = swap(f, dir, kind);
          };
          await expect(run(f)).rejects.toMatchObject({ code: "SYMLINK_FORBIDDEN" });
          expect(stagedIn).toBe(dir);
          const done = requireValue(swapped);
          expect(temps(done.moved)).toHaveLength(1);
          expect(fs.readdirSync(dir)).toEqual(kind === "symlink" ? ["sentinel"] : []);
          expect(outsideState(f)).toEqual(before);
          expect(fs.readFileSync(f.claude, "utf8")).toBe(original);
          expect(cleanups(f)).toHaveLength(1);

          done.restore();
          await run(f);
          expect(temps(dir)).toEqual([]);
          expect(cleanups(f)).toEqual([]);
          expect(fs.readFileSync(f.claude, "utf8")).toBe(after);
          expect(outsideState(f)).toEqual(before);
        },
      );
  },
);
