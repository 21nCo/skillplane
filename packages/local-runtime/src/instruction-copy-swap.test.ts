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
const { approve, claudeInstructionFixtures, original, publish } =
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
      const { draft } = await f.runtime.adoptInstructions(f.project, f.claude);
      const { skill, versionId } = requireValue(draft);
      await approve(f.provider, skill.id, versionId);
      await f.runtime.sync(f.project);
      await publish(f.provider, skill.id, v2);
      const { version } = await f.provider.retrieve(skill.id);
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
      it.each(["symlink", "directory"])(
        `leaves the temp file of the ${name} to the next run when a %s replaces it`,
        async (kind) => {
          const f = createFixture();
          const dir = await prepare(f);
          const moved = `${dir}.moved`;
          const outside = join(f.root, "outside");
          const sentinel = join(outside, "sentinel");
          fs.mkdirSync(outside);
          fs.writeFileSync(sentinel, "sentinel: not Skillplane's file\n");
          const outsideState = () => ({
            names: fs.readdirSync(outside),
            text: fs.readFileSync(sentinel, "utf8"),
            mode: fs.statSync(sentinel).mode,
            ino: fs.statSync(sentinel).ino,
          });
          const before = outsideState();

          let stagedIn: string | undefined;
          hook.staged = (temp) => {
            stagedIn = dirname(temp);
            fs.renameSync(dir, moved);
            if (kind === "symlink") fs.symlinkSync(outside, dir, "dir");
            else fs.mkdirSync(dir, { mode: 0o700 });
          };
          await expect(run(f)).rejects.toMatchObject({ code: "SYMLINK_FORBIDDEN" });
          expect(stagedIn).toBe(dir);
          expect(temps(moved)).toHaveLength(1);
          expect(fs.readdirSync(dir)).toEqual(kind === "symlink" ? ["sentinel"] : []);
          expect(outsideState()).toEqual(before);
          expect(fs.readFileSync(f.claude, "utf8")).toBe(original);
          expect(cleanups(f)).toHaveLength(1);

          fs.rmSync(dir, { recursive: true });
          fs.renameSync(moved, dir);
          await run(f);
          expect(temps(dir)).toEqual([]);
          expect(cleanups(f)).toEqual([]);
          expect(fs.readFileSync(f.claude, "utf8")).toBe(after);
          expect(outsideState()).toEqual(before);
        },
      );
  },
);
