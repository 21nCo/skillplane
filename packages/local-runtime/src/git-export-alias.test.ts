import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  writeFileSync,
} from "node:fs";
import type * as NodeFs from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { writeWorkspaceRepository } from "./git-export.js";

// Stands in for NTFS, which can give LongDirectory the short name LONGDI~1:
// both names then open the same directory.
vi.mock("node:fs", async (importOriginal) => {
  const fs = await importOriginal<typeof NodeFs>();
  const resolveAlias = (path: string) => path.replaceAll("LONGDI~1", "LongDirectory");
  return {
    ...fs,
    mkdirSync: (path: string, options?: NodeFs.MakeDirectoryOptions) =>
      fs.mkdirSync(resolveAlias(path), options),
    writeFileSync: (
      path: string,
      data: string | Uint8Array,
      options?: NodeFs.WriteFileOptions,
    ) => {
      fs.writeFileSync(resolveAlias(path), data, options);
    },
  };
});

const bytes = (text: string) => new TextEncoder().encode(text);
const aliased = new Map([
  ["skills/x/assets/LongDirectory/a.txt", bytes("a")],
  ["skills/x/assets/LONGDI~1/b.txt", bytes("b")],
]);

describe("export to a file system that aliases directory names", () => {
  it("fails instead of merging two directories and removes the target it created", () => {
    const base = realpathSync(mkdtempSync(join(tmpdir(), "skillplane-git-alias-")));
    const out = join(base, "clone");
    expect(() => writeWorkspaceRepository(out, aliased, false, "win32")).toThrow(
      expect.objectContaining({
        code: "EXPORT_WRITE_FAILED",
        message: expect.stringContaining("EEXIST"),
      }),
    );
    expect(existsSync(out)).toBe(false);
  });

  it("leaves the previous entries of a forced export in place", () => {
    const out = realpathSync(mkdtempSync(join(tmpdir(), "skillplane-git-alias-")));
    mkdirSync(join(out, "skills"));
    writeFileSync(join(out, "skills", "old.txt"), "old");
    expect(() => writeWorkspaceRepository(out, aliased, true, "win32")).toThrow(
      expect.objectContaining({ code: "EXPORT_WRITE_FAILED" }),
    );
    expect(readdirSync(out)).toEqual(["skills"]);
    expect(readFileSync(join(out, "skills", "old.txt"), "utf8")).toBe("old");
  });

  it("writes several files and nested directories below one directory", () => {
    const out = realpathSync(mkdtempSync(join(tmpdir(), "skillplane-git-alias-")));
    const tree = new Map([
      ["skills/x/assets/LongDirectory/a.txt", bytes("a")],
      ["skills/x/assets/LongDirectory/nested/c.txt", bytes("c")],
      ["skills/x/assets/LongDirectory/z.txt", bytes("z")],
    ]);
    writeWorkspaceRepository(out, tree, false, "win32");
    for (const [path, content] of tree)
      expect(readFileSync(join(out, path))).toEqual(Buffer.from(content));
  });
});
