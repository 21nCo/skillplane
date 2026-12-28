import {
  chmodSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { randomUUID } from "node:crypto";
import { afterEach, expect, vi } from "vitest";
import { hash } from "./files.js";
import {
  InstructionProjections,
  LocalStore,
  LocalWorkspaceProvider,
  Projections,
  Runtime,
  requireValue,
  type ProjectionFault,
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

type InstructionFixture = ReturnType<ReturnType<typeof instructionFixtures>>;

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

/** Adopts the file and syncs its published draft: managed, holding original. */
export async function managed(
  f: Pick<InstructionFixture, "runtime" | "provider" | "project" | "claude">,
): Promise<string> {
  const adopted = await f.runtime.adoptInstructions(f.project, f.claude);
  const draft = requireValue(adopted.draft);
  await approve(f.provider, draft.skill.id, draft.versionId);
  await f.runtime.sync(f.project);
  return draft.skill.id;
}

/**
 * Publishes the instructions for a target that holds no file, which Skillplane
 * then creates; synced unless told not to.
 */
export async function created(
  f: Pick<InstructionFixture, "runtime" | "provider" | "project" | "claude">,
  instructions: string,
  sync = true,
): Promise<string> {
  unlinkSync(f.claude);
  const { skillId } = await f.provider.create({
    kind: "instructions",
    slug: "global-agents",
    name: "Global agents",
    description: "",
    tags: [],
    visibility: "private",
    instructions,
    assets: [],
    idempotencyKey: "create",
  });
  if (sync) await f.runtime.sync(f.project);
  return skillId;
}

/**
 * Runs act once, when a command of the runtime first reaches point. Returns the
 * step that ends the faults; an act that throws stops the command there.
 */
export function faultAt(
  f: Pick<InstructionFixture, "runtime" | "store">,
  point: ProjectionFault,
  act: () => void,
): () => void {
  const runtime = f.runtime as unknown as { projections: Projections };
  const pending = new Set([point]);
  runtime.projections = new Projections(f.store, (reached) => {
    if (pending.delete(reached)) act();
  });
  return () => {
    runtime.projections = new Projections(f.store);
  };
}

interface FileState {
  bytes: string;
  mode: number;
  ino: number;
}

/** Every file in the outside directory: its bytes, mode and inode. */
export function outsideState(f: { outside: string }): Record<string, FileState> {
  return Object.fromEntries(
    readdirSync(f.outside).map((name) => {
      const stat = lstatSync(join(f.outside, name));
      return [
        name,
        {
          bytes: readFileSync(join(f.outside, name), "utf8"),
          mode: stat.mode & 0o777,
          ino: stat.ino,
        },
      ];
    }),
  );
}

export type Swap = "symlink" | "directory";

/**
 * Moves dir away and puts a symlink to the outside directory, or a new empty
 * directory, at its path. Returns the check that nothing landed in the
 * replacement and the step that puts the real directory back.
 */
export function swap(
  f: { outside: string },
  dir: string,
  kind: Swap,
): { replacementEmpty: () => void; restore: () => void; moved: string } {
  const moved = `${dir}.moved`;
  renameSync(dir, moved);
  if (kind === "symlink") symlinkSync(f.outside, dir, "dir");
  else mkdirSync(dir, { mode: 0o700 });
  return {
    moved,
    replacementEmpty: () => {
      if (kind === "directory") expect(readdirSync(dir)).toEqual([]);
    },
    restore: () => {
      rmSync(dir, { recursive: true, force: true });
      renameSync(moved, dir);
    },
  };
}
