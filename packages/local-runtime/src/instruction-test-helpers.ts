import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { randomUUID } from "node:crypto";
import { afterEach, vi } from "vitest";
import { hash } from "./files.js";
import {
  InstructionProjections,
  LocalStore,
  LocalWorkspaceProvider,
  Runtime,
  requireValue,
} from "./index.js";

const claudeTarget = { adapter: "claude", artifact: "global-agents" };
export const original = "# My agents file\n\nAlways run the tests.\n";
export const sha = (text: string | Uint8Array) => `sha256:${hash(text)}`;

export function instructionFixtures(prefix: string) {
  const resources: { root: string; stores: LocalStore[] }[] = [];
  afterEach(() => {
    vi.unstubAllEnvs();
    for (const { root, stores } of resources.splice(0)) {
      for (const store of stores) store.close();
      rmSync(root, { recursive: true, force: true });
    }
  });
  return (instructions: unknown[] = [claudeTarget]) => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
    const home = join(root, "home");
    mkdirSync(home);
    vi.stubEnv("HOME", home);
    const state = join(home, ".skillplane");
    const store = new LocalStore(state);
    const stores = [store];
    resources.push({ root, stores });
    const runtime = new Runtime(store);
    const project = join(root, "project");
    mkdirSync(project);
    const context = runtime.setup(project, "Personal");
    runtime.configure(project, { ...context, instructions });
    const provider = new LocalWorkspaceProvider(store, context.primary.id);
    const claude = join(home, ".claude", "CLAUDE.md");
    const codex = join(home, ".codex", "AGENTS.md");
    /** A second connection to the same state, as another Skillplane process has. */
    const reopen = () => {
      const other = new LocalStore(state);
      stores.push(other);
      return other;
    };
    return { root, home, store, runtime, project, provider, claude, codex, reopen };
  };
}

export function claudeInstructionFixtures(prefix: string) {
  const create = instructionFixtures(prefix);
  return () => {
    const fixture = create();
    const { claude } = fixture;
    mkdirSync(dirname(claude));
    writeFileSync(claude, original);
    chmodSync(claude, 0o640);
    const id = InstructionProjections.id(claude);
    const projections = join(dirname(claude), ".skillplane-projections");
    const generations = join(projections, "instructions", id);
    return { ...fixture, id, generations, backup: join(generations, "backup") };
  };
}

export async function approve(
  provider: LocalWorkspaceProvider,
  skillId: string,
  versionId: string,
): Promise<void> {
  const rows = (await provider.candidates(skillId)) as {
    reviewId: string;
    expectedUpdatedAt: string;
  }[];
  const row = requireValue(rows.find((candidate) => candidate.reviewId === versionId));
  await provider.decide(
    skillId,
    versionId,
    row.expectedUpdatedAt,
    true,
    "Reviewed",
    randomUUID(),
  );
}

export async function publish(
  provider: LocalWorkspaceProvider,
  skillId: string,
  text: string,
): Promise<void> {
  const { version, bundle } = await provider.retrieve(skillId);
  const path = "AGENTS.md";
  const amended = await provider.amend({
    skillId,
    baseVersionId: version.id,
    proposedBump: "minor",
    idempotencyKey: randomUUID(),
    changes: [
      {
        operation: "replace",
        path,
        expectedSha256: hash(requireValue(bundle.files.get(path))),
        content: text,
      },
    ],
    learning: {
      summary: "Update global instructions",
      observation: "The instructions changed",
      rationale: "Publish the updated instructions",
      confidence: "high",
      evidence: [],
      evidenceUnavailableReason: "Editorial update",
      validation: [],
      validationNotRunReason: "No executable change",
      sourceContextId: null,
      tags: [],
      externalReferences: [],
      extra: {},
    },
  });
  await approve(provider, skillId, amended.versionId);
}
