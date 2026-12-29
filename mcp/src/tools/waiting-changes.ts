import {
  amendmentPolicyDecisionSchema,
  McpToolError,
  type SkillCandidateWithdrawOutput,
  type SkillCandidatesWaitingInput,
  type SkillCandidateWithdrawInput,
} from "@skillplane/mcp-schema";
import { principalForWorkspace } from "../auth.js";
import { resolveSkill } from "./resolve.js";
import { decidedCandidate } from "./skill-lifecycle.js";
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
      const mayPublish =
        runtime.identity.kind === "oauth" &&
        runtime.identity.scopes.includes("skills:publish");
      const changes = result.changes.map((change) => ({
        ...change,
        canPublish: mayPublish && change.canPublish,
      }));
      return { output: { requestId: execution.requestId, ...result, changes } };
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
      const detail = await runtime.services.amendmentReviewService.withdraw({
        principal: skill.principal,
        skillId: skill.id,
        reviewId: input.reviewId,
        reason: input.reason,
        idempotencyKey: input.idempotencyKey,
        requestId: execution.requestId,
        fencingEpoch: runtime.fencingEpoch,
        auditContext: mutationAuditContext(runtime, input.caller),
      });
      const { review, candidate } = detail;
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
        result: decidedCandidate(detail, policyDecision.data ?? null),
      };
      return { output };
    },
  );
}
