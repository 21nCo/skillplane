import {
  skillAmendInputSchema,
  type SkillAmendInput,
  type SkillAmendOutput,
} from "@skillplane/mcp-schema";
import { amendmentResultSummary } from "@skillplane/domain";
import {
  McpFnValidationError,
  type McpFnJsonSchema,
  type McpFnSchemaIssue,
} from "@mcpfn/core";
import { amendmentWireIssues, collectMcpAmendmentFaults } from "../schema-issues.js";
import { resolveSkill } from "./resolve.js";
import {
  executeMutationTool,
  errorResult,
  mapMcpToolError,
  mutationAuditContext,
  type McpToolRuntime,
} from "./shared.js";

export function rejectInvalidSkillAmend(
  runtime: Pick<McpToolRuntime, "requestId">,
  args: Record<string, unknown>,
  wire?: { issues: readonly McpFnSchemaIssue[]; schema: McpFnJsonSchema },
) {
  const parsed = skillAmendInputSchema.safeParse(args);
  const faults = collectMcpAmendmentFaults(args, parsed.error?.issues ?? []);
  const error = mapMcpToolError(faults);
  if (wire) {
    throw new McpFnValidationError(error.message, {
      issues: amendmentWireIssues(args, wire.issues, wire.schema),
      ...error.details,
    });
  }
  return errorResult(error, runtime.requestId ?? `mcp:${crypto.randomUUID()}`);
}

export function skillAmend(runtime: McpToolRuntime, input: SkillAmendInput) {
  return executeMutationTool(
    runtime,
    "skill_amend",
    input.caller,
    async (execution) => {
      const skill = await resolveSkill(
        runtime,
        execution,
        { id: input.skillId },
        {
          action: "skills:amend",
          allowPublic: false,
          includeArchived: true,
        },
      );
      if (!skill.principal) {
        throw new Error("WORKSPACE_FORBIDDEN");
      }
      const amended = await runtime.services.amendmentService.amend({
        skillId: skill.id,
        principal: skill.principal,
        baseVersionId: input.baseVersionId,
        proposedBump: input.proposedBump,
        changes: input.changes,
        learning: input.learning,
        includeResult: input.includeResult,
        caller: {
          agent: input.caller.agentName,
          model: input.caller.modelName,
          client: input.caller.clientName,
          runId: input.caller.runId,
          sessionId: input.caller.sessionId,
          conversationId: input.caller.conversationId,
          forUserId: runtime.identity.userId,
        },
        idempotencyKey: input.idempotencyKey,
        requestId: execution.requestId,
        fencingEpoch: runtime.fencingEpoch,
        auditContext: mutationAuditContext(runtime, input.caller),
      });
      execution.setScope({
        resourceType: "skill_version",
        resourceId: amended.candidate.id,
        versionId: amended.candidate.id,
        versionDigest: amended.candidate.digest,
      });
      const output: SkillAmendOutput = {
        requestId: execution.requestId,
        skillId: skill.id,
        baseVersionId: input.baseVersionId,
        candidate: {
          id: amended.candidate.id,
          revision: amended.candidate.revision,
          state: amended.autoPublished ? "published" : "candidate",
          semanticVersion: amended.candidate.semanticVersion,
          digest: amended.candidate.digest,
          proposedBump: input.proposedBump,
          createdAt: amended.candidate.createdAt,
          publishedAt: amended.candidate.publishedAt,
        },
        review: {
          id: amended.review.id,
          status: amended.review.status,
        },
        policyDecision: amended.policyDecision,
        autoPublished: amended.autoPublished,
        ...(input.includeResult === true
          ? { result: amendmentResultSummary(amended) }
          : {}),
      };
      return { output };
    },
  );
}
