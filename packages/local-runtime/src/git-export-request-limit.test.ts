import { describe, expect, it } from "vitest";
import {
  canonicalizeBundleFiles,
  type WorkspaceRepositorySkill,
} from "@skillplane/storage";
import { exported } from "../tests/support/git-export-source.js";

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

/** Exports the skills and counts the GitHub requests sent to read them back. */
async function counted(skills: readonly WorkspaceRepositorySkill[]) {
  let requests = 0;
  const read = await exported(skills, (github) => (input, init) => {
    requests += 1;
    return github(input, init);
  });
  return { read, requests: () => requests };
}

const intact = (skill: WorkspaceRepositorySkill) => [
  `skills/${skill.slug}`,
  null,
  skill.digest,
];

describe("Git source request limit on a workspace export", () => {
  it("reads an export of 197 distinct contents as a whole in exactly 200 requests", async () => {
    const skills = await skillPair(96, 96);
    expect(distinctContents(skills)).toBe(197);
    const source = await counted(skills);

    expect(await source.read()).toEqual(skills.map(intact));
    expect(source.requests()).toBe(200);
  }, 30_000);

  it("refuses an export of 198 distinct contents as a whole, while each skill path still imports", async () => {
    const skills = await skillPair(96, 97);
    expect(distinctContents(skills)).toBe(198);
    const source = await counted(skills);

    await expect(source.read()).rejects.toThrow(
      "Source exceeds the 200 request import limit; reduce its skill/file scope",
    );
    expect(source.requests()).toBeLessThanOrEqual(200);
    for (const skill of skills)
      expect(await source.read(`skills/${skill.slug}`)).toEqual([intact(skill)]);
  }, 30_000);
});
