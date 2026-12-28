import type { SkillRetrieveInput, SkillRetrieveOutput } from "@skillplane/mcp-schema";
import { compositionPlanSchema, McpToolError } from "@skillplane/mcp-schema";
import {
  bundleEntrypoint,
  bundleKind,
  canonicalizeBundle,
  stableJson,
  verifyBundleDigest,
  type CanonicalBundle,
} from "@skillplane/storage";
import {
  contextOutput,
  resolveContext,
  resolveSkill,
  resolveVersion,
  type ResolvedVersion,
} from "./resolve.js";
import { executeReadTool, reportedKind, type McpToolRuntime } from "./shared.js";

function equalBytes(left: Uint8Array, right: Uint8Array): boolean {
  return (
    left.byteLength === right.byteLength &&
    left.every((byte, index) => byte === right[index])
  );
}

export async function loadExactCanonicalBundle(
  runtime: McpToolRuntime,
  version: ResolvedVersion,
): Promise<CanonicalBundle> {
  const stored = await runtime.services.bundleStorage.getCanonicalBundle(
    version.objectKey,
    version.digest,
  );
  const current = await canonicalizeBundle(stored.bytes);
  const canonical = await verifyBundleDigest(current, version.digest);
  if (
    !canonical ||
    (current.digest !== version.digest && version.state !== "published") ||
    canonical.digest !== version.digest ||
    canonical.bytes.byteLength !== version.byteSize ||
    !equalBytes(canonical.bytes, stored.bytes) ||
    stableJson(canonical.manifest) !== stableJson(version.manifest)
  ) {
    throw new McpToolError(
      "R2_OBJECT_MISMATCH",
      "The stored skill bundle failed exact digest validation",
      { status: 503, retryable: true },
    );
  }
  return canonical;
}

function decodeInstructions(bytes: Uint8Array | undefined): string {
  if (!bytes) {
    throw new McpToolError(
      "R2_OBJECT_MISMATCH",
      "The stored skill bundle is missing its instructions",
      { status: 503, retryable: true },
    );
  }
  try {
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    throw new McpToolError(
      "R2_OBJECT_MISMATCH",
      "The stored skill instructions are not valid UTF-8",
      { status: 503, retryable: true },
    );
  }
}

export function skillRetrieve(runtime: McpToolRuntime, input: SkillRetrieveInput) {
  return executeReadTool(runtime, "skill_retrieve", input.caller, async (execution) => {
    let skill = await resolveSkill(runtime, execution, input.skill, {
      action: "skills:read",
      allowPublic: true,
    });
    const version = await resolveVersion(runtime, execution, skill, input.version, {
      forDependencyUpgrade: true,
    });
    let selectedContext: SkillRetrieveOutput["context"] = null;
    if (input.context) {
      skill = await resolveSkill(runtime, execution, input.skill, {
        action: "contexts:read",
        allowPublic: false,
      });
      const context = await resolveContext(
        runtime,
        execution,
        skill,
        input.context.selector,
      );
      selectedContext = await contextOutput(runtime, context, {
        knowledge: input.context.knowledge,
        includeNotes: input.context.includeNotes,
      });
    }
    const bundle = await loadExactCanonicalBundle(runtime, version);
    if (bundleKind(bundle.skill) !== skill.kind) {
      throw new McpToolError(
        "R2_OBJECT_MISMATCH",
        "The stored bundle does not match the artifact kind",
        { status: 503, retryable: true },
      );
    }
    const output: SkillRetrieveOutput = {
      ...(bundle.skill.formatVersion === 2
        ? {
            composition: compositionPlanSchema.parse(
              await runtime.services.compositionService.resolve(
                version.id,
                skill.principal,
                "execute",
                true,
              ),
            ),
          }
        : {}),
      requestId: execution.requestId,
      skill: {
        id: skill.id,
        workspaceId: skill.workspaceId,
        workspaceSlug: skill.workspaceSlug,
        slug: skill.slug,
        name: skill.name,
        description: skill.description,
        tags: [...skill.tags],
        visibility: skill.visibility,
        ...reportedKind(skill.kind),
      },
      version: {
        id: version.id,
        revision: version.revision,
        semanticVersion: version.semanticVersion,
        state: version.state,
        digest: version.digest,
        byteSize: version.byteSize,
        manifest: {
          ...bundle.manifest,
          files: bundle.manifest.files.map((file) => ({ ...file })),
        },
        createdAt: version.createdAt,
        publishedAt: version.publishedAt,
      },
      instructions: decodeInstructions(
        bundle.files.get(bundleEntrypoint(bundle.skill)),
      ),
      files: bundle.manifest.files.map((file) => ({ ...file })),
      context: selectedContext,
    };
    // Public agent-use stats count skills only, like the skill totals.
    return skill.kind === "instructions" ? { output, countMetric: false } : { output };
  });
}
