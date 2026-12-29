import {
  amendmentPolicyDecisionSchema,
  McpToolError,
  type SkillCandidateWithdrawOutput,
  type SkillCandidatesWaitingInput,
  type SkillCandidateWithdrawInput,
} from "@skillplane/mcp-schema";
import { principalForWorkspace } from "../auth.js";
import { resolveSkill } from "./resolve.js";
import {
  executeMutationTool,
  executeReadTool,
  mutationAuditContext,
  roleCanReadCandidates,
  type McpToolRuntime,
} from "./shared.js";

export function skillCandidatesWaiting(
  runtime: McpToolRuntime,
  input: SkillCandidatesWaitingInput,
) {
  return executeReadTool(
    runtime,
    "skill_candidates_waiting",
    input.caller,
    async (execution) => {
      const principal = await principalForWorkspace(
        runtime.services,
        runtime.identity,
        input.workspaceId,
        "skills:read",
      );
      if (!principal || !roleCanReadCandidates(principal.role, principal)) {
        throw new McpToolError(
          "WORKSPACE_FORBIDDEN",
          "The principal cannot read skill candidates",
          {
            status: 403,
          },
        );
      }
      execution.setScope({
        workspaceId: input.workspaceId,
        resourceType: "workspace",
        resourceId: input.workspaceId,
      });
      const result = await runtime.services.amendmentReviewService.listWaiting({
        principal,
        limit: input.limit,
        cursor: input.cursor,
      });
      return { output: { requestId: execution.requestId, ...result } };
    },
  );
}

export function skillCandidateWithdraw(
  runtime: McpToolRuntime,
  input: SkillCandidateWithdrawInput,
) {
  return executeMutationTool(
    runtime,
    "skill_candidate_withdraw",
    input.caller,
    async (execution) => {
      const skill = await resolveSkill(runtime, execution, input.skill, {
        action: "skills:amend",
        allowPublic: false,
        includeArchived: true,
      });
      if (!skill.principal) throw new Error("WORKSPACE_FORBIDDEN");
      const { review, candidate } =
        await runtime.services.amendmentReviewService.withdraw({
          principal: skill.principal,
          skillId: skill.id,
          reviewId: input.reviewId,
          reason: input.reason,
          idempotencyKey: input.idempotencyKey,
          requestId: execution.requestId,
          fencingEpoch: runtime.fencingEpoch,
          auditContext: mutationAuditContext(runtime, input.caller),
        });
      execution.setScope({
        resourceType: "skill_version",
        resourceId: candidate.id,
        versionId: candidate.id,
        versionDigest: candidate.digest,
      });
      const policyDecision = amendmentPolicyDecisionSchema.safeParse(
        review.policyDecision,
      );
      const output: SkillCandidateWithdrawOutput = {
        requestId: execution.requestId,
        skillId: skill.id,
        result: {
          review: {
            id: review.id,
            status: review.status,
            decisionReason: review.decisionReason,
            requestedBy: {
              actorType: review.requestedByActorType,
              agent: review.requestedByAgent,
              model: review.requestedByModel,
            },
            policyDecision: policyDecision.data ?? null,
            reviewedAt: review.reviewedAt,
            createdAt: review.createdAt,
            updatedAt: review.updatedAt,
          },
          candidate: {
            id: candidate.id,
            revision: candidate.revision,
            semanticVersion: candidate.semanticVersion,
            state: candidate.status,
            source: candidate.source,
            digest: candidate.digest,
            baseVersionId: candidate.baseVersionId,
            proposedBump: candidate.proposedBump,
            changeSummary: candidate.changeSummary,
            createdAt: candidate.createdAt,
            publishedAt: candidate.publishedAt,
          },
        },
      };
      return { output };
    },
  );
}
