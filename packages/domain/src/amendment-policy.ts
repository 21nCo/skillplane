import { stableJson } from "@skillplane/storage";
import type { Pool, PoolClient } from "pg";
import { authorize } from "./authorization.js";
import { DomainError } from "./errors.js";
import { hashIdempotentRequest, type IdempotencyStore } from "./idempotency.js";
import type { Principal, ServicePrincipalScope } from "./principal.js";
import type { SemanticBump } from "./skill-versions.js";
import { withDomainTransaction } from "./transactions.js";
import { insertPrincipalAudit, type MutationAuditContext } from "./mutation-audit.js";
import {
  effectiveAmendmentPolicy,
  isPolicyAboveRule,
  readWorkspacePublishingRule,
  type WorkspacePublishingRule,
} from "./workspace-publishing-rule.js";

export interface ReviewRequiredPolicy {
  readonly mode: "review_required";
}

/** Setting a policy is never a condition for publishing by one. */
export type PolicyRequiredScope = Exclude<ServicePrincipalScope, "skills:policy">;

export interface TrustedAutoPublishRule {
  readonly credentialId: string;
  readonly requiredScopes: readonly PolicyRequiredScope[];
  readonly maxBump: SemanticBump;
  readonly allowedContextIds: readonly string[];
  readonly dailyLimit: number | null;
}

export interface TrustedAutoPublishPolicy {
  readonly mode: "trusted_auto_publish";
  readonly rules: readonly TrustedAutoPublishRule[];
}

export type AmendmentPolicy = ReviewRequiredPolicy | TrustedAutoPublishPolicy;

export interface AmendmentPolicyDecision {
  readonly outcome: "review_required" | "auto_publish";
  readonly reason:
    | "policy_requires_review"
    | "human_principal"
    | "credential_not_trusted"
    | "scope_requirement_not_met"
    | "bump_exceeds_limit"
    | "context_not_allowed"
    | "daily_limit_reached"
    | "trusted_rule_matched";
  readonly matchedRule: number | null;
}

const BUMP_RANK: Readonly<Record<SemanticBump, number>> = {
  patch: 1,
  minor: 2,
  major: 3,
};
const POLICY_KEYS = new Set(["mode", "rules"]);
const RULE_KEYS = new Set([
  "credentialId",
  "requiredScopes",
  "maxBump",
  "allowedContextIds",
  "dailyLimit",
]);
const SCOPES = new Set<PolicyRequiredScope>([
  "skills:read",
  "skills:write",
  "skills:amend",
  "contexts:read",
  "contexts:write",
  "members:read",
  "members:write",
  "analytics:read",
  "audit:read",
]);

function invalid(message: string, field = "policy"): never {
  throw new DomainError("AMENDMENT_POLICY_INVALID", message, 400, { field });
}

function record(value: unknown, field: string): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return invalid(`${field} must be an object`, field);
  }
  return value as Record<string, unknown>;
}

function strictKeys(
  value: Record<string, unknown>,
  allowed: ReadonlySet<string>,
  field: string,
): void {
  const key = Object.keys(value).find((candidate) => !allowed.has(candidate));
  if (key) invalid(`${field}.${key} is not supported`, `${field}.${key}`);
}

function shortText(value: unknown, field: string): string {
  if (typeof value !== "string" || !value.trim() || value.trim().length > 240) {
    return invalid(`${field} is required`, field);
  }
  return value.trim();
}

export function parseAmendmentPolicy(value: unknown): AmendmentPolicy {
  const policy = record(value, "policy");
  strictKeys(policy, POLICY_KEYS, "policy");
  if (policy.mode === "review_required") {
    if (policy.rules !== undefined) {
      invalid("Review-required policy cannot define trusted rules", "policy.rules");
    }
    return { mode: "review_required" };
  }
  if (policy.mode !== "trusted_auto_publish") {
    invalid(
      "policy.mode must be review_required or trusted_auto_publish",
      "policy.mode",
    );
  }
  if (
    !Array.isArray(policy.rules) ||
    policy.rules.length < 1 ||
    policy.rules.length > 50
  ) {
    invalid("Trusted auto-publish policy requires 1 to 50 rules", "policy.rules");
  }
  const rules = policy.rules.map((entry, index) => {
    const field = `policy.rules[${String(index)}]`;
    const rule = record(entry, field);
    strictKeys(rule, RULE_KEYS, field);
    if (
      rule.maxBump !== "patch" &&
      rule.maxBump !== "minor" &&
      rule.maxBump !== "major"
    ) {
      invalid(`${field}.maxBump must be patch, minor, or major`, `${field}.maxBump`);
    }
    if (!Array.isArray(rule.requiredScopes) || rule.requiredScopes.length < 1) {
      invalid(`${field}.requiredScopes must not be empty`, `${field}.requiredScopes`);
    }
    const requiredScopes = [
      ...new Set(
        rule.requiredScopes.map((scope, scopeIndex) => {
          if (typeof scope !== "string" || !SCOPES.has(scope as PolicyRequiredScope)) {
            invalid(
              `${field}.requiredScopes contains an unsupported scope`,
              `${field}.requiredScopes[${String(scopeIndex)}]`,
            );
          }
          return scope as PolicyRequiredScope;
        }),
      ),
    ].sort();
    if (!requiredScopes.includes("skills:amend")) {
      invalid(
        `${field}.requiredScopes must include skills:amend`,
        `${field}.requiredScopes`,
      );
    }
    if (!Array.isArray(rule.allowedContextIds) || rule.allowedContextIds.length > 100) {
      invalid(
        `${field}.allowedContextIds must contain at most 100 contexts`,
        `${field}.allowedContextIds`,
      );
    }
    const allowedContextIds = [
      ...new Set(
        rule.allowedContextIds.map((contextId, contextIndex) =>
          shortText(contextId, `${field}.allowedContextIds[${String(contextIndex)}]`),
        ),
      ),
    ].sort();
    if (
      rule.dailyLimit !== null &&
      (!Number.isSafeInteger(rule.dailyLimit) ||
        (rule.dailyLimit as number) < 1 ||
        (rule.dailyLimit as number) > 10_000)
    ) {
      invalid(`${field}.dailyLimit must be null or 1 to 10,000`, `${field}.dailyLimit`);
    }
    return {
      credentialId: shortText(rule.credentialId, `${field}.credentialId`),
      requiredScopes,
      maxBump: rule.maxBump,
      allowedContextIds,
      dailyLimit: rule.dailyLimit as number | null,
    } satisfies TrustedAutoPublishRule;
  });
  return { mode: "trusted_auto_publish", rules };
}

export interface DecisionDetail {
  readonly rule: {
    readonly source: "skill" | "workspace";
    readonly index: number | null;
  } | null;
  readonly maxBump: SemanticBump | null;
  readonly limit: {
    readonly scope: "skill" | "workspace";
    readonly used: number;
    readonly allowed: number;
    readonly resetsAt: string;
  } | null;
}

interface AmendmentPolicyEvaluation {
  readonly policy: AmendmentPolicy;
  readonly principal: Principal;
  readonly proposedBump: SemanticBump;
  readonly sourceContextId: string | null;
  readonly dailyPublicationCounts: ReadonlyMap<number, number>;
  readonly workspaceRule?: WorkspacePublishingRule | null;
  readonly workspaceDailyCount?: number;
  readonly now?: Date;
}

export function evaluateAmendmentPolicy(
  options: AmendmentPolicyEvaluation,
): AmendmentPolicyDecision {
  return explainAmendmentDecision(options).decision;
}

export function explainAmendmentDecision(options: AmendmentPolicyEvaluation): {
  decision: AmendmentPolicyDecision;
  detail: DecisionDetail;
} {
  const { policy, principal, proposedBump, sourceContextId, workspaceRule } = options;
  const waiting = (
    reason: AmendmentPolicyDecision["reason"],
    rule: DecisionDetail["rule"] = null,
    maxBump: DecisionDetail["maxBump"] = null,
    limit: DecisionDetail["limit"] = null,
  ) => ({
    decision: { outcome: "review_required" as const, reason, matchedRule: null },
    detail: { rule, maxBump, limit },
  });
  if (policy.mode === "review_required") return waiting("policy_requires_review");
  if (principal.kind !== "service") return waiting("human_principal");

  const midnight = new Date(options.now ?? new Date());
  midnight.setUTCHours(24, 0, 0, 0);
  const resetsAt = midnight.toISOString();
  const workspaceUsed = options.workspaceDailyCount ?? 0;
  const workspaceAllowed = workspaceRule?.dailyLimit ?? null;
  const workspaceEntry = { source: "workspace", index: null } as const;
  let nearest = waiting("credential_not_trusted");
  let exhaustedSkill: ReturnType<typeof waiting> | undefined;
  for (const [index, rule] of policy.rules.entries()) {
    if (rule.credentialId !== principal.servicePrincipalId) continue;
    const skillEntry = { source: "skill", index } as const;
    if (!rule.requiredScopes.every((scope) => principal.scopes.includes(scope))) {
      nearest = waiting("scope_requirement_not_met", skillEntry, rule.maxBump);
      continue;
    }
    if (BUMP_RANK[proposedBump] > BUMP_RANK[rule.maxBump]) {
      nearest = waiting("bump_exceeds_limit", skillEntry, rule.maxBump);
      continue;
    }
    if (
      rule.allowedContextIds.length > 0 &&
      (!sourceContextId || !rule.allowedContextIds.includes(sourceContextId))
    ) {
      nearest = waiting("context_not_allowed", skillEntry, rule.maxBump);
      continue;
    }
    const skillUsed = options.dailyPublicationCounts.get(index) ?? 0;
    if (rule.dailyLimit !== null && skillUsed >= rule.dailyLimit) {
      if (workspaceRule && !workspaceRule.credentialIds.includes(rule.credentialId)) {
        return waiting("credential_not_trusted", workspaceEntry, workspaceRule.maxBump);
      }
      nearest = waiting("daily_limit_reached", skillEntry, rule.maxBump, {
        scope: "skill",
        used: skillUsed,
        allowed: rule.dailyLimit,
        resetsAt,
      });
      exhaustedSkill = nearest;
      continue;
    }
    if (workspaceRule) {
      if (!workspaceRule.credentialIds.includes(rule.credentialId)) {
        nearest = waiting(
          "credential_not_trusted",
          workspaceEntry,
          workspaceRule.maxBump,
        );
        continue;
      }
      if (BUMP_RANK[proposedBump] > BUMP_RANK[workspaceRule.maxBump]) {
        nearest = waiting("bump_exceeds_limit", workspaceEntry, workspaceRule.maxBump);
        continue;
      }
      if (workspaceAllowed !== null && workspaceUsed >= workspaceAllowed) {
        nearest =
          exhaustedSkill ??
          waiting("daily_limit_reached", workspaceEntry, workspaceRule.maxBump, {
            scope: "workspace",
            used: workspaceUsed,
            allowed: workspaceAllowed,
            resetsAt,
          });
        continue;
      }
    }

    const skillRemaining =
      rule.dailyLimit === null ? Infinity : rule.dailyLimit - skillUsed;
    const workspaceRemaining =
      workspaceAllowed === null ? Infinity : workspaceAllowed - workspaceUsed;
    const limit =
      rule.dailyLimit !== null && skillRemaining <= workspaceRemaining
        ? {
            scope: "skill" as const,
            used: skillUsed + 1,
            allowed: rule.dailyLimit,
            resetsAt,
          }
        : workspaceAllowed !== null
          ? {
              scope: "workspace" as const,
              used: workspaceUsed + 1,
              allowed: workspaceAllowed,
              resetsAt,
            }
          : null;
    return {
      decision: {
        outcome: "auto_publish",
        reason: "trusted_rule_matched",
        matchedRule: index,
      },
      detail: { rule: skillEntry, maxBump: rule.maxBump, limit },
    };
  }
  return nearest;
}

interface EffectivePolicy {
  workspaceRule: Pick<
    WorkspacePublishingRule,
    "credentialIds" | "maxBump" | "dailyLimit"
  > | null;
  effectivePolicy: AmendmentPolicy;
}

function policyExplanation(
  policy: AmendmentPolicy,
  rule: WorkspacePublishingRule | null,
): EffectivePolicy {
  return {
    workspaceRule: rule && {
      credentialIds: rule.credentialIds,
      maxBump: rule.maxBump,
      dailyLimit: rule.dailyLimit,
    },
    effectivePolicy: effectiveAmendmentPolicy(policy, rule),
  };
}

function denied(credentialId: string, rule: WorkspacePublishingRule | null): never {
  throw new DomainError(
    "AMENDMENT_POLICY_DENIED",
    "The requested change is outside the rules this credential may set",
    403,
    {
      allowedMaxBump: rule?.maxBump ?? null,
      allowedDailyLimit: rule?.dailyLimit ?? null,
      allowedCredentialId: credentialId,
    },
  );
}

function mergeCredentialPolicy(
  current: AmendmentPolicy,
  requested: AmendmentPolicy,
  credentialId: string,
  rule: WorkspacePublishingRule | null,
): AmendmentPolicy {
  if (!rule?.credentialIds.includes(credentialId)) denied(credentialId, rule);
  const rules = current.mode === "trusted_auto_publish" ? [...current.rules] : [];
  const index = rules.findIndex((entry) => entry.credentialId === credentialId);
  const previous = rules[index];
  if (rules.findLastIndex((entry) => entry.credentialId === credentialId) !== index) {
    denied(credentialId, rule);
  }
  if (requested.mode === "review_required") {
    if (!previous) return current;
    const restricted =
      previous.allowedContextIds.length > 0 ||
      previous.requiredScopes.some((scope) => scope !== "skills:amend");
    const displacedIds = rules.slice(index + 1).map((entry) => entry.credentialId);
    if (
      restricted ||
      displacedIds.some(
        (id) =>
          rules.findIndex((entry) => entry.credentialId === id) !==
          rules.findLastIndex((entry) => entry.credentialId === id),
      )
    ) {
      denied(credentialId, rule);
    }
    rules.splice(index, 1);
  } else {
    const [entry] = requested.rules;
    if (requested.rules.length !== 1 || entry?.credentialId !== credentialId) {
      denied(credentialId, rule);
    }
    if (
      isPolicyAboveRule(requested, rule) ||
      (previous &&
        (!previous.requiredScopes.every((scope) =>
          entry.requiredScopes.includes(scope),
        ) ||
          (previous.allowedContextIds.length > 0 &&
            (entry.allowedContextIds.length === 0 ||
              !entry.allowedContextIds.every((id) =>
                previous.allowedContextIds.includes(id),
              )))))
    ) {
      denied(credentialId, rule);
    }
    if (index === -1) rules.push(entry);
    else rules[index] = entry;
    if (rules.length > 50) denied(credentialId, rule);
  }
  return rules.length > 0
    ? { mode: "trusted_auto_publish", rules }
    : { mode: "review_required" };
}

export class AmendmentPolicyService {
  constructor(
    private readonly pool: Pool,
    private readonly idempotency: IdempotencyStore,
    private readonly controlPool: Pool = pool,
  ) {}

  async get(options: {
    readonly skillId: string;
    readonly principal: Principal;
    readonly includeEffective?: boolean;
  }): Promise<{ policy: AmendmentPolicy } & Partial<EffectivePolicy>> {
    authorize(options.principal, "skills:read");
    const {
      skillId,
      principal: { workspaceId },
    } = options;
    const read = async (client: Pool | PoolClient) => {
      const result = await client.query<{ amendment_policy: unknown }>(
        `SELECT amendment_policy FROM skills WHERE id = $1 AND workspace_id = $2`,
        [skillId, workspaceId],
      );
      if (!result.rows[0]) {
        throw new DomainError("SKILL_NOT_FOUND", "Skill was not found", 404);
      }
      return parseAmendmentPolicy(result.rows[0].amendment_policy);
    };
    if (!options.includeEffective) return { policy: await read(this.pool) };
    return withDomainTransaction(
      this.pool,
      "skill.amendment-policy.get",
      async ({ client }) => {
        const policy = await read(client);
        const rule = await readWorkspacePublishingRule(client, workspaceId);
        return { policy, ...policyExplanation(policy, rule) };
      },
    );
  }

  async update(options: {
    readonly skillId: string;
    readonly principal: Principal;
    readonly policy: unknown;
    readonly expectedPolicy?: unknown;
    readonly expectedUpdatedAt?: unknown;
    readonly includeEffective?: boolean;
    readonly requireCurrentLegacyReplay?: boolean;
    readonly idempotencyKey: string;
    readonly requestId: string;
    readonly fencingEpoch?: number;
    readonly auditContext?: MutationAuditContext;
  }): Promise<
    { policy: AmendmentPolicy; updatedAt: string } & Partial<EffectivePolicy>
  > {
    const { principal, skillId } = options;
    const { workspaceId } = principal;
    const action = principal.kind === "service" ? "skills:policy" : "skills:publish";
    authorize(principal, action);
    const requested = parseAmendmentPolicy(options.policy);
    const expectedPolicy =
      options.expectedPolicy === undefined
        ? undefined
        : parseAmendmentPolicy(options.expectedPolicy);
    const expectedUpdatedAt = (() => {
      if (options.expectedUpdatedAt === undefined) return undefined;
      const timestamp =
        typeof options.expectedUpdatedAt === "string"
          ? Date.parse(options.expectedUpdatedAt)
          : NaN;
      if (!Number.isFinite(timestamp)) {
        throw new DomainError(
          "VALIDATION_FAILED",
          "expectedUpdatedAt must be an ISO 8601 timestamp",
          400,
          { field: "expectedUpdatedAt" },
        );
      }
      return new Date(timestamp).toISOString();
    })();
    const requestHash = await hashIdempotentRequest({
      operation: "skill.amendment-policy.update",
      skillId,
      policy: requested,
      expectedUpdatedAt: expectedUpdatedAt ?? null,
      ...(expectedPolicy !== undefined ? { expectedPolicy } : {}),
    });
    const claim = await this.idempotency.claim<{
      policy: AmendmentPolicy;
      updatedAt?: string;
      explanation?: EffectivePolicy;
    }>({
      workspaceId,
      principal,
      operation: `skill.amendment-policy.update:${skillId}`,
      key: options.idempotencyKey,
      requestHash,
      fencingEpoch: options.fencingEpoch,
    });
    const answer = (
      policy: AmendmentPolicy,
      updatedAt: string,
      explanation?: EffectivePolicy,
    ) => ({
      policy,
      updatedAt,
      ...(options.includeEffective ? explanation : {}),
    });
    if (claim.state === "replay") {
      const { policy, updatedAt, explanation } = claim.responseBody;
      if (updatedAt) return answer(policy, updatedAt, explanation);
      // Older replay records stored only the policy.
      return withDomainTransaction(this.pool, options.requestId, async ({ client }) => {
        const {
          rows: [skill],
        } = await client.query<{ updated_at: Date; amendment_policy: unknown }>(
          "SELECT updated_at, amendment_policy FROM skills WHERE id = $1 AND workspace_id = $2",
          [skillId, workspaceId],
        );
        if (!skill)
          throw new DomainError("SKILL_NOT_FOUND", "Skill was not found", 404);
        if (
          options.requireCurrentLegacyReplay &&
          stableJson(parseAmendmentPolicy(skill.amendment_policy)) !==
            stableJson(policy)
        ) {
          throw new DomainError(
            "SKILL_METADATA_CONFLICT",
            "The replayed policy no longer matches the current policy. Read the current policy before updating it.",
            409,
          );
        }
        const rule = options.includeEffective
          ? await readWorkspacePublishingRule(client, workspaceId)
          : null;
        return answer(
          policy,
          skill.updated_at.toISOString(),
          policyExplanation(policy, rule),
        );
      });
    }
    try {
      return await withDomainTransaction(
        this.pool,
        options.requestId,
        async ({ client }) => {
          const rule = await readWorkspacePublishingRule(
            client,
            workspaceId,
            action === "skills:policy" ? { lock: "share" } : {},
          );
          if (
            principal.kind === "service" &&
            !rule?.credentialIds.includes(principal.servicePrincipalId)
          ) {
            denied(principal.servicePrincipalId, rule);
          }
          const {
            rows: [current],
          } = await client.query<{
            updated_at: Date;
            amendment_policy: unknown;
          }>(
            `SELECT updated_at, amendment_policy
               FROM skills
              WHERE id = $1 AND workspace_id = $2 AND (NOT $3::boolean OR archived_at IS NULL)
              FOR UPDATE`,
            [skillId, workspaceId, principal.kind === "service"],
          );
          if (!current)
            throw new DomainError("SKILL_NOT_FOUND", "Skill was not found", 404);

          const policy =
            principal.kind === "service"
              ? mergeCredentialPolicy(
                  parseAmendmentPolicy(current.amendment_policy),
                  requested,
                  principal.servicePrincipalId,
                  rule,
                )
              : requested;
          await this.validateReferences(client, workspaceId, skillId, requested);
          const currentUpdatedAt = current.updated_at.toISOString();
          if (
            expectedUpdatedAt !== undefined &&
            currentUpdatedAt !== expectedUpdatedAt
          ) {
            throw new DomainError(
              "SKILL_METADATA_CONFLICT",
              "Skill metadata changed after it was read",
              409,
              { currentUpdatedAt },
            );
          }
          if (
            expectedPolicy !== undefined &&
            stableJson(parseAmendmentPolicy(current.amendment_policy)) !==
              stableJson(expectedPolicy)
          ) {
            throw new DomainError(
              "AMENDMENT_POLICY_CONFLICT",
              "Skill amendment policy changed after it was read",
              409,
            );
          }
          const {
            rows: [updated],
          } = await client.query<{ updated_at: Date }>(
            `UPDATE skills
                SET amendment_policy = $3,
                    updated_at = GREATEST(
                      clock_timestamp(),
                      updated_at + interval '1 millisecond'
                    )
              WHERE id = $1 AND workspace_id = $2
              RETURNING updated_at`,
            [skillId, workspaceId, policy],
          );
          if (!updated)
            throw new DomainError("SKILL_NOT_FOUND", "Skill was not found", 404);
          await insertPrincipalAudit(client, principal, {
            ...(options.auditContext ? { auditContext: options.auditContext } : {}),
            eventType: "skill.amendment_policy.updated",
            action,
            requestId: options.requestId,
            resourceType: "skill",
            resourceId: skillId,
            skillId,
            metadata: { policy, previousUpdatedAt: currentUpdatedAt },
          });
          const updatedAt = updated.updated_at.toISOString();
          const explanation = policyExplanation(policy, rule);
          await this.idempotency.complete(client, claim.identity, 200, {
            policy,
            updatedAt,
            explanation,
          });
          return answer(policy, updatedAt, explanation);
        },
        { fencingEpoch: options.fencingEpoch },
      );
    } catch (error) {
      await this.idempotency
        .release(claim.identity, options.fencingEpoch)
        .catch(() => undefined);
      throw error;
    }
  }

  private async validateReferences(
    client: PoolClient,
    workspaceId: string,
    skillId: string,
    policy: AmendmentPolicy,
  ): Promise<void> {
    if (policy.mode === "review_required") return;
    const control = this.controlPool === this.pool ? client : this.controlPool;
    for (const [index, rule] of policy.rules.entries()) {
      const credential = await control.query(
        `SELECT id
           FROM service_principals
          WHERE id = $1 AND workspace_id = $2 AND revoked_at IS NULL`,
        [rule.credentialId, workspaceId],
      );
      if (!credential.rows[0]) {
        invalid(
          `policy.rules[${String(index)}].credentialId is not an active workspace credential`,
          `policy.rules[${String(index)}].credentialId`,
        );
      }
      if (rule.allowedContextIds.length) {
        const contexts = await client.query<{ id: string }>(
          `SELECT id
             FROM skill_contexts
            WHERE workspace_id = $1 AND skill_id = $2 AND id = ANY($3::text[])
              AND archived_at IS NULL`,
          [workspaceId, skillId, rule.allowedContextIds],
        );
        if (contexts.rowCount !== rule.allowedContextIds.length) {
          invalid(
            `policy.rules[${String(index)}].allowedContextIds contains an unavailable context`,
            `policy.rules[${String(index)}].allowedContextIds`,
          );
        }
      }
    }
  }
}

const DAILY_AUTO_PUBLICATION_FILTER = `
    AND source = 'agent_amendment' AND status = 'published'
    AND policy_decision->>'outcome' = 'auto_publish'
    AND published_at >= date_trunc('day', COALESCE($3::timestamptz, now()) AT TIME ZONE 'UTC')
                        AT TIME ZONE 'UTC'
    AND published_at < (date_trunc('day', COALESCE($3::timestamptz, now()) AT TIME ZONE 'UTC')
                        + interval '1 day') AT TIME ZONE 'UTC'`;

const DAILY_AUTO_PUBLICATIONS = `
  FROM skill_versions
  WHERE workspace_id = $1 AND skill_id = $2
  ${DAILY_AUTO_PUBLICATION_FILTER}`;

interface PublicationCount {
  readonly rule_index: number | null;
  readonly created_by_actor_type: string;
  readonly created_by_actor_id: string;
  readonly count: string;
}

export async function countRuleAutoPublications(
  client: PoolClient,
  workspaceId: string,
  skillId: string,
  options: {
    readonly now?: Date;
    readonly rules?: readonly TrustedAutoPublishRule[];
  } = {},
): Promise<ReadonlyMap<number, number>> {
  const result = await client.query<PublicationCount>(
    `SELECT (policy_decision->>'matchedRule')::integer AS rule_index,
            created_by_actor_type, created_by_actor_id, count(*)::text AS count
       ${DAILY_AUTO_PUBLICATIONS}
        AND policy_decision->>'matchedRule' ~ '^[0-9]+$'
      GROUP BY 1, 2, 3`,
    [workspaceId, skillId, options.now ?? null],
  );
  return countsByRule(result.rows, options.rules);
}

function countsByRule(
  rows: readonly PublicationCount[],
  rules?: readonly TrustedAutoPublishRule[],
): ReadonlyMap<number, number> {
  const counts = new Map<number, number>();
  const positionsByCredential = new Map<string, number[]>();
  if (rules) {
    for (const [index, rule] of rules.entries()) {
      const positions = positionsByCredential.get(rule.credentialId) ?? [];
      positions.push(index);
      positionsByCredential.set(rule.credentialId, positions);
    }
  }
  for (const row of rows) {
    if (row.rule_index === null) continue;
    if (rules && row.created_by_actor_type !== "service_principal") continue;
    const positions =
      !rules || rules[row.rule_index]?.credentialId === row.created_by_actor_id
        ? [row.rule_index]
        : (positionsByCredential.get(row.created_by_actor_id) ?? []);
    for (const index of positions) {
      counts.set(index, (counts.get(index) ?? 0) + Number(row.count));
    }
  }
  return counts;
}

export async function countSkillAutoPublications(
  client: PoolClient,
  workspaceId: string,
  skillId: string,
  now?: Date,
): Promise<number> {
  const result = await client.query<{ count: string }>(
    `SELECT count(*)::text AS count ${DAILY_AUTO_PUBLICATIONS}`,
    [workspaceId, skillId, now ?? null],
  );
  return Number(result.rows[0]?.count ?? 0);
}

export async function listDailyAutoPublicationCounts(
  client: PoolClient,
  workspaceId: string,
  skillIds: readonly string[],
) {
  const result = await client.query<PublicationCount & { skill_id: string }>(
    `SELECT skill_id, CASE WHEN policy_decision->>'matchedRule' ~ '^[0-9]+$'
                        THEN (policy_decision->>'matchedRule')::integer END AS rule_index,
            created_by_actor_type, created_by_actor_id, count(*)::text AS count
       FROM skill_versions
      WHERE workspace_id = $1 AND skill_id = ANY($2::text[])
        ${DAILY_AUTO_PUBLICATION_FILTER}
      GROUP BY 1, 2, 3, 4`,
    [workspaceId, skillIds, null],
  );
  const bySkill = new Map<string, PublicationCount[]>();
  for (const row of result.rows) {
    const rows = bySkill.get(row.skill_id) ?? [];
    rows.push(row);
    bySkill.set(row.skill_id, rows);
  }
  return (skillId: string, writtenRules?: readonly TrustedAutoPublishRule[]) => {
    const rows = bySkill.get(skillId) ?? [];
    return {
      usedToday: rows.reduce((used, row) => used + Number(row.count), 0),
      ruleCounts: countsByRule(rows, writtenRules),
    };
  };
}
