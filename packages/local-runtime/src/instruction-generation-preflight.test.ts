import {
  lstatSync,
  mkdirSync,
  readFileSync,
  readlinkSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { requireValue } from "./index.js";
import { hash, inventory } from "./files.js";
import {
  approve,
  claudeInstructionFixtures,
  managed,
  original,
  publish,
} from "./instruction-test-helpers.js";

const v2 = "# Global agents\n\nPrefer small commits.\n";
const skillV2 = "Check the example twice.";
const createFixture = claudeInstructionFixtures("skillplane-preflight-");

/** An installed skill and instructions file, each with a newer version to sync. */
async function outdated() {
  const f = createFixture();
  const instructionsId = await managed(f);
  const { skillId, versionId } = await f.provider.create({
    slug: "example-skill",
    name: "Example skill",
    description: "An example skill",
    tags: [],
    visibility: "private",
    instructions: "Check the example.",
    assets: [],
    idempotencyKey: "create-example-skill",
  });
  f.runtime.configure(f.project, {
    ...f.runtime.project(f.project),
    targets: [{ adapter: "claude" }],
  });
  const skill = requireValue((await f.runtime.sync(f.project))[0]);

  const { bundle } = await f.provider.retrieve(skillId);
  const amended = await f.provider.amend({
    skillId,
    baseVersionId: versionId,
    proposedBump: "patch",
    idempotencyKey: randomUUID(),
    changes: [
      {
        operation: "replace",
        path: "SKILL.md",
        expectedSha256: hash(requireValue(bundle.files.get("SKILL.md"))),
        content: skillV2,
      },
    ],
    learning: {
      summary: "Check twice",
      observation: "One check missed a problem",
      rationale: "Give the skill a newer version",
      confidence: "high",
      evidence: [],
      evidenceUnavailableReason: "Example",
      validation: [],
      validationNotRunReason: "Example",
      sourceContextId: null,
      tags: [],
      externalReferences: [],
      extra: {},
    },
  });
  await approve(f.provider, skillId, amended.versionId);
  await publish(f.provider, instructionsId, v2);

  const next = await f.provider.retrieve(instructionsId);
  const generation = join(
    f.generations,
    encodeURIComponent(next.version.id),
    "AGENTS.md",
  );
  mkdirSync(dirname(generation), { recursive: true, mode: 0o700 });
  const installed = () => ({
    link: readlinkSync(skill.path),
    skill: inventory(skill.generation),
    instructions: readFileSync(f.claude, "utf8"),
    records: ["projection:", "instruction:"].map((prefix) => f.store.entries(prefix)),
  });
  const syncsBoth = async () => {
    const synced = await f.runtime.syncTargets(f.project);
    expect(synced.projections.map((r) => r.version.id)).toEqual([amended.versionId]);
    expect(readFileSync(join(skill.path, "snapshot", "SKILL.md"), "utf8")).toContain(
      skillV2,
    );
    expect(synced.instructions.map((r) => r.version.id)).toEqual([next.version.id]);
    expect(readFileSync(f.claude, "utf8")).toBe(v2);
    expect(lstatSync(generation).isFile()).toBe(true);
    expect(readFileSync(generation, "utf8")).toBe(v2);
  };
  return { ...f, generation, installed, syncsBoth };
}

describe("an entry already at the instructions generation path", () => {
  it("refuses a directory before any skill changes, then syncs once it is gone", async () => {
    const f = await outdated();
    mkdirSync(f.generation);
    const before = f.installed();
    expect(before.instructions).toBe(original);
    const failure = await f.runtime.sync(f.project).catch((error: unknown) => error);
    expect(f.installed()).toEqual(before);
    expect(failure).toMatchObject({
      code: "UNSAFE_FILE",
      message: expect.stringContaining(f.generation),
    });

    rmSync(f.generation, { recursive: true });
    await f.syncsBoth();
  });

  it("replaces a regular, singly linked file", async () => {
    const f = await outdated();
    writeFileSync(f.generation, "left by an earlier attempt\n");
    await f.syncsBoth();
  });

  describe.skipIf(process.platform === "win32")("a symlink", () => {
    it("is refused before any skill changes when its target exists", async () => {
      const f = await outdated();
      symlinkSync(f.claude, f.generation);
      const before = f.installed();
      await expect(f.runtime.sync(f.project)).rejects.toMatchObject({
        code: "UNSAFE_FILE",
      });
      expect(f.installed()).toEqual(before);
    });

    it("is still replaced when its target is missing", async () => {
      const f = await outdated();
      symlinkSync(join(f.root, "missing"), f.generation);
      await f.syncsBoth();
    });
  });
});
