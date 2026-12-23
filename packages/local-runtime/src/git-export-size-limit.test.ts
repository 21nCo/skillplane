import { createHash } from "node:crypto";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  gitSourceConfig,
  PublicGitHubSourceProvider,
} from "../../domain/src/git-source-provider.js";
import {
  commitDirectory,
  gitRepositoryGitHubFetcher,
} from "../../testing/src/git-directory.js";
import {
  canonicalizeBundleFiles,
  serializeWorkspaceRepository,
  type WorkspaceRepositorySkill,
} from "@skillplane/storage";
import { writeWorkspaceRepository } from "./index.js";

const MIB = 1024 * 1024;
// The documented limit, not the importer's constant, so changing it fails here.
const LIMIT = 20 * MIB;

const directories: string[] = [];
afterEach(() => {
  for (const directory of directories.splice(0))
    rmSync(directory, { recursive: true, force: true });
});

/**
 * A skill with one asset per size. The contents are fixed pseudorandom bytes,
 * which do not compress, so each skill stays far from the expansion-ratio limit
 * and, at up to 7 MiB, below the 10 MiB compressed limit.
 */
async function published(
  slug: string,
  sizes: number[],
): Promise<WorkspaceRepositorySkill> {
  const files = new Map<string, Uint8Array>([
    ["SKILL.md", new TextEncoder().encode(`# ${slug}\n`)],
  ]);
  for (const [index, outputLength] of sizes.entries()) {
    const path = `assets/${String(index)}.bin`;
    files.set(
      path,
      createHash("shake256", { outputLength }).update(`${slug}/${path}`).digest(),
    );
  }
  const bundle = await canonicalizeBundleFiles({
    skill: {
      formatVersion: 1,
      entrypoint: "SKILL.md",
      name: slug,
      slug,
      description: "Exported workflow",
      tags: [],
    },
    files,
  });
  return {
    id: `skill:${slug}`,
    slug,
    visibility: "private",
    semanticVersion: "1.0.0",
    digest: bundle.digest,
    bundle,
  };
}

const byteSize = (skills: readonly WorkspaceRepositorySkill[]) =>
  skills.reduce((total, skill) => total + skill.bundle.manifest.expandedByteSize, 0);

/** Three skills whose files, generated skill.json included, total `bytes`. */
async function skillsTotalling(bytes: number): Promise<WorkspaceRepositorySkill[]> {
  const full = [
    await published("alpha", [3.5 * MIB, 3.5 * MIB]),
    await published("bravo", [3.5 * MIB, 3.5 * MIB]),
  ];
  // skill.json has the same length for any seven-digit asset size, so one
  // measured build gives the size that makes the total exact.
  const measured = await published("charlie", [3 * MIB, 2 * MIB]);
  const missing = bytes - byteSize([...full, measured]);
  const skills = [...full, await published("charlie", [3 * MIB, 2 * MIB + missing])];
  expect(byteSize(skills)).toBe(bytes);
  return skills;
}

/** Exports and commits the skills, and reads the commit as a Git source would. */
async function exported(skills: readonly WorkspaceRepositorySkill[]) {
  const directory = realpathSync(mkdtempSync(join(tmpdir(), "skillplane-git-size-")));
  directories.push(directory);
  writeWorkspaceRepository(
    directory,
    await serializeWorkspaceRepository(skills),
    false,
  );
  commitDirectory(directory);
  const importer = new PublicGitHubSourceProvider(
    gitRepositoryGitHubFetcher(directory),
  );
  return async (path?: string) => {
    const { skills: read } = await importer.snapshot(
      gitSourceConfig({ repositoryUrl: "https://github.com/acme/skills", path }),
    );
    return read.map((skill) => [skill.path, skill.error, skill.bundle?.digest]);
  };
}

describe("size limit of a Git source for a whole export", () => {
  it("reads an export with exactly 20 MiB of skill files as a whole", async () => {
    const skills = await skillsTotalling(LIMIT);
    const read = await exported(skills);
    expect(await read()).toEqual(
      skills.map((skill) => [`skills/${skill.slug}`, null, skill.digest]),
    );
  }, 60_000);

  it("refuses an export one byte larger as a whole, and each skill path still imports", async () => {
    const skills = await skillsTotalling(LIMIT + 1);
    const read = await exported(skills);
    await expect(read()).rejects.toThrow(
      "Source exceeds the 20 MiB expanded import limit",
    );
    for (const skill of skills)
      expect(await read(`skills/${skill.slug}`)).toEqual([
        [`skills/${skill.slug}`, null, skill.digest],
      ]);
  }, 60_000);
});
