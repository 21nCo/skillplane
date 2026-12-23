import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  canonicalizeBundleFiles,
  serializeWorkspaceRepository,
  type WorkspaceRepositorySkill,
} from "@skillplane/storage";
import {
  gitSourceConfig,
  PublicGitHubSourceProvider,
  type GitSnapshot,
} from "../../domain/src/git-source-provider.js";
import {
  commitDirectory,
  gitRepositoryGitHubFetcher,
} from "../../testing/src/git-directory.js";
import { writeWorkspaceRepository } from "./index.js";

const directories: string[] = [];
afterEach(() => {
  for (const directory of directories.splice(0))
    rmSync(directory, { recursive: true, force: true });
});

/**
 * Two skills that share one file. Each also has SKILL.md, skill.json and its own
 * assets, so a whole import fetches 5 + alphaAssets + betaAssets distinct contents.
 */
async function skillPair(
  alphaAssets: number,
  betaAssets: number,
): Promise<WorkspaceRepositorySkill[]> {
  const skills: WorkspaceRepositorySkill[] = [];
  for (const [slug, assets] of [
    ["alpha", alphaAssets],
    ["beta", betaAssets],
  ] as const) {
    const files = new Map<string, Uint8Array>([
      ["SKILL.md", Buffer.from(slug)],
      ["assets/shared.txt", Buffer.from("shared")],
    ]);
    for (let index = 0; index < assets; index += 1)
      files.set(`assets/${String(index)}.txt`, Buffer.from(`${slug} ${String(index)}`));
    const bundle = await canonicalizeBundleFiles({
      skill: {
        formatVersion: 1,
        entrypoint: "SKILL.md",
        name: slug,
        slug,
        description: "",
        tags: [],
      },
      files,
    });
    skills.push({
      id: slug,
      slug,
      visibility: "private",
      semanticVersion: "1.0.0",
      digest: bundle.digest,
      bundle,
    });
  }
  return skills;
}

function distinctContents(skills: readonly WorkspaceRepositorySkill[]): number {
  return new Set(
    skills.flatMap((skill) =>
      [...skill.bundle.files.values()].map((bytes) =>
        Buffer.from(bytes).toString("base64"),
      ),
    ),
  ).size;
}

/** Exports and commits the skills, then reads them back as Git sources would, counting GitHub requests. */
async function exported(skills: readonly WorkspaceRepositorySkill[]) {
  const directory = realpathSync(
    mkdtempSync(join(tmpdir(), "skillplane-request-limit-")),
  );
  directories.push(directory);
  writeWorkspaceRepository(
    directory,
    await serializeWorkspaceRepository(skills),
    false,
  );
  commitDirectory(directory);
  const github = gitRepositoryGitHubFetcher(directory);
  let requests = 0;
  const importer = new PublicGitHubSourceProvider((input, init) => {
    requests += 1;
    return github(input, init);
  });
  return {
    requests: () => requests,
    read: (path?: string) =>
      importer.snapshot(
        gitSourceConfig({ repositoryUrl: "https://github.com/acme/skills", path }),
      ),
  };
}

const summary = (snapshot: GitSnapshot) =>
  snapshot.skills.map((skill) => [skill.path, skill.error, skill.bundle?.digest]);
const intact = (skill: WorkspaceRepositorySkill) => [
  `skills/${skill.slug}`,
  null,
  skill.digest,
];

describe("Git source request limit on a workspace export", () => {
  it("reads an export of 197 distinct contents as a whole in exactly 200 requests", async () => {
    const skills = await skillPair(96, 96);
    expect(distinctContents(skills)).toBe(197);
    const source = await exported(skills);

    expect(summary(await source.read())).toEqual(skills.map(intact));
    expect(source.requests()).toBe(200);
  }, 30_000);

  it("refuses an export of 198 distinct contents as a whole, while each skill path still imports", async () => {
    const skills = await skillPair(96, 97);
    expect(distinctContents(skills)).toBe(198);
    const source = await exported(skills);

    await expect(source.read()).rejects.toThrow(
      "Source exceeds the 200 request import limit; reduce its skill/file scope",
    );
    expect(source.requests()).toBeLessThanOrEqual(200);
    for (const skill of skills)
      expect(summary(await source.read(`skills/${skill.slug}`))).toEqual([
        intact(skill),
      ]);
  }, 30_000);
});
