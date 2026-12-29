import type { Pool, PoolClient } from "pg";
import { parseAmendmentPolicy, type AmendmentPolicy } from "./amendment-policy.js";
import { authorize } from "./authorization.js";
import { AuthorizationError, DomainError } from "./errors.js";
import { hashIdempotentRequest, type IdempotencyStore } from "./idempotency.js";
import { insertPrincipalAudit, type MutationAuditContext } from "./mutation-audit.js";
import type { Principal } from "./principal.js";
import { SEMANTIC_BUMPS, type SemanticBump } from "./skill-versions.js";
import { withDomainTransaction } from "./transactions.js";

export interface WorkspacePublishingRule {
  readonly credentialIds: readonly string[];
  readonly maxBump: SemanticBump;
  readonly dailyLimit: number | null;
  readonly newSkillPolicy: AmendmentPolicy;
}

export interface StoredWorkspacePublishingRule extends WorkspacePublishingRule {
  readonly updatedAt: string;
  readonly updatedBy: string;
}

const RULE_KEYS = new Set(["credentialIds", "maxBump", "dailyLimit", "newSkillPolicy"]);

function invalid(field: string, message: string): never {
  throw new DomainError("PUBLISHING_RULE_INVALID", message, 400, {
    field,
  });
}

function isBump(value: unknown): value is SemanticBump {
  return SEMANTIC_BUMPS.some((bump) => bump === value);
}

export function parseWorkspacePublishingRule(value: unknown): WorkspacePublishingRule {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return invalid("rule", "The publishing rule must be an object");
  }
  if (Object.keys(value).some((key) => !RULE_KEYS.has(key))) {
    return invalid("rule", "The publishing rule contains an unsupported field");
  }
  const {
    credentialIds: ids,
    maxBump,
    dailyLimit,
    newSkillPolicy: policy,
  } = value as Record<string, unknown>;
  if (!Array.isArray(ids) || ids.length < 1 || ids.length > 50) {
    return invalid("rule.credentialIds", "Choose 1 to 50 credentials");
  }
  const credentialIds = Array.from(ids, (id: unknown) => {
    if (typeof id !== "string" || !id.trim() || id.trim().length > 240) {
      return invalid("rule.credentialIds", "Each credential must have a valid id");
    }
    return id.trim();
  });
  if (!isBump(maxBump)) {
    return invalid("rule.maxBump", "The maximum bump must be patch, minor, or major");
  }
  if (
    dailyLimit !== null &&
    (typeof dailyLimit !== "number" ||
      !Number.isInteger(dailyLimit) ||
      dailyLimit < 1 ||
      dailyLimit > 10_000)
  ) {
    return invalid("rule.dailyLimit", "The daily limit must be null or 1 to 10,000");
  }

  let newSkillPolicy: AmendmentPolicy;
  try {
    newSkillPolicy = parseAmendmentPolicy(policy);
  } catch (error) {
    if (!(error instanceof DomainError) || error.code !== "AMENDMENT_POLICY_INVALID") {
      throw error;
    }
    return invalid("rule.newSkillPolicy", "The starting policy is invalid");
  }
  if (
    newSkillPolicy.mode === "trusted_auto_publish" &&
    newSkillPolicy.rules.some(
      (rule) => !isBump(rule.maxBump) || rule.allowedContextIds.length > 0,
    )
  ) {
    return invalid(
      "rule.newSkillPolicy",
      "Starting rules must use a valid bump and cannot require specific contexts",
    );
  }
  const rule = { credentialIds, maxBump, dailyLimit, newSkillPolicy };
  if (isPolicyAboveRule(newSkillPolicy, rule)) {
    return invalid(
      "rule.newSkillPolicy",
      "The starting policy exceeds the workspace rule",
    );
  }
  return rule;
}

export async function lockWorkspacePublishingRule(
  client: PoolClient,
  workspaceId: string,
  mode: "share" | "exclusive",
): Promise<void> {
  const lock =
    mode === "share" ? "pg_advisory_xact_lock_shared" : "pg_advisory_xact_lock";
  await client.query(`SELECT ${lock}(hashtextextended($1, 0))`, [
    `publishing-rule:${workspaceId}`,
  ]);
}

export async function readWorkspacePublishingRule(
  client: PoolClient,
  workspaceId: string,
  options: { readonly lock?: "share" } = {},
): Promise<StoredWorkspacePublishingRule | null> {
  if (options.lock === "share") {
    await lockWorkspacePublishingRule(client, workspaceId, "share");
  }
  return readRule(client, workspaceId, options.lock === "share");
}

async function readRule(
  client: Pick<PoolClient, "query">,
  workspaceId: string,
  lockRow = false,
): Promise<StoredWorkspacePublishingRule | null> {
  const result = await client.query<{
    credential_ids: string[];
    max_bump: SemanticBump;
    daily_limit: number | null;
    new_skill_policy: unknown;
    updated_at: Date;
    updated_by: string;
  }>(
    `SELECT credential_ids, max_bump, daily_limit, new_skill_policy, updated_at, updated_by
       FROM workspace_publishing_rules
      WHERE workspace_id = $1${lockRow ? " FOR SHARE" : ""}`,
    [workspaceId],
  );
  const row = result.rows[0];
  if (!row) return null;
  return {
    ...parseWorkspacePublishingRule({
      credentialIds: row.credential_ids,
      maxBump: row.max_bump,
      dailyLimit: row.daily_limit,
      newSkillPolicy: row.new_skill_policy,
    }),
    updatedAt: row.updated_at.toISOString(),
    updatedBy: row.updated_by,
  };
}

export function effectiveAmendmentPolicy(
  policy: AmendmentPolicy,
  rule: WorkspacePublishingRule | null,
): AmendmentPolicy {
  if (!rule || policy.mode === "review_required") return policy;
  const rules = policy.rules
    .filter((entry) => rule.credentialIds.includes(entry.credentialId))
    .map((entry) => {
      const maxBump =
        SEMANTIC_BUMPS.indexOf(entry.maxBump) > SEMANTIC_BUMPS.indexOf(rule.maxBump)
          ? rule.maxBump
          : entry.maxBump;
      const dailyLimit =
        rule.dailyLimit === null
          ? entry.dailyLimit
          : Math.min(entry.dailyLimit ?? rule.dailyLimit, rule.dailyLimit);
      return maxBump === entry.maxBump && dailyLimit === entry.dailyLimit
        ? entry
        : { ...entry, maxBump, dailyLimit };
    });
  if (rules.length === 0) return { mode: "review_required" };
  return rules.length === policy.rules.length &&
    rules.every((entry, i) => entry === policy.rules[i])
    ? policy
    : { mode: "trusted_auto_publish", rules };
}

export function isPolicyAboveRule(
  policy: AmendmentPolicy,
  rule: WorkspacePublishingRule | null,
): boolean {
  return effectiveAmendmentPolicy(policy, rule) !== policy;
}

const UPDATE_OPERATION = "workspace.publishing_rule.update";

export class WorkspacePublishingRuleService {
  constructor(
    private readonly pool: Pool,
    private readonly idempotency: IdempotencyStore,
    private readonly controlPool: Pool = pool,
  ) {}

  async get({ principal }: { readonly principal: Principal }) {
    authorize(principal, "skills:read");
    return readRule(this.pool, principal.workspaceId);
  }

  async put(options: {
    readonly principal: Principal;
    readonly rule: unknown;
    readonly expectedUpdatedAt: string | null;
    readonly idempotencyKey: string;
    readonly requestId: string;
    readonly fencingEpoch?: number;
    readonly auditContext?: MutationAuditContext;
  }): Promise<StoredWorkspacePublishingRule | null> {
    const { principal, requestId, fencingEpoch } = options;
    authorize(principal, "skills:publish");
    if (
      principal.kind !== "user" ||
      (principal.role !== "owner" && principal.role !== "admin")
    ) {
      throw new AuthorizationError();
    }
    const rule =
      options.rule === null ? null : parseWorkspacePublishingRule(options.rule);
    const expected = options.expectedUpdatedAt;
    const timestamp = typeof expected === "string" ? Date.parse(expected) : NaN;
    if (expected !== null && !Number.isFinite(timestamp)) {
      return invalid(
        "expectedUpdatedAt",
        "expectedUpdatedAt must be a timestamp or null",
      );
    }
    const expectedUpdatedAt =
      expected === null ? null : new Date(timestamp).toISOString();
    const { workspaceId } = principal;
    const requestHash = await hashIdempotentRequest({
      operation: UPDATE_OPERATION,
      rule,
      expectedUpdatedAt,
    });
    const claim = await this.idempotency.claim<{
      rule: StoredWorkspacePublishingRule | null;
    }>({
      workspaceId,
      principal,
      operation: UPDATE_OPERATION,
      key: options.idempotencyKey,
      requestHash,
      fencingEpoch,
    });
    if (claim.state === "replay") return claim.responseBody.rule;

    try {
      return await withDomainTransaction(
        this.pool,
        requestId,
        async ({ client }) => {
          await lockWorkspacePublishingRule(client, workspaceId, "exclusive");
          const previousRule = await readRule(client, workspaceId, true);
          const knownIds = new Set(previousRule?.credentialIds);
          const newIds = [...new Set(rule?.credentialIds)].filter(
            (id) => !knownIds.has(id),
          );
          if (newIds.length) {
            const control = this.controlPool === this.pool ? client : this.controlPool;
            const { rowCount } = await control.query(
              `SELECT id FROM service_principals
                WHERE workspace_id = $1 AND id = ANY($2::text[]) AND revoked_at IS NULL
                  AND (expires_at IS NULL OR expires_at > statement_timestamp())`,
              [workspaceId, newIds],
            );
            if (rowCount !== newIds.length) {
              invalid(
                "rule.credentialIds",
                "Each new credential must be an active workspace key",
              );
            }
          }
          const currentUpdatedAt = previousRule?.updatedAt ?? null;
          if (currentUpdatedAt !== expectedUpdatedAt) {
            throw new DomainError(
              "PUBLISHING_RULE_CONFLICT",
              "The publishing rule changed after it was read",
              409,
              { currentUpdatedAt },
            );
          }

          let stored: StoredWorkspacePublishingRule | null = null;
          if (rule) {
            const {
              rows: [row],
            } = await client.query<{ updated_at: Date }>(
              `INSERT INTO workspace_publishing_rules
                 (workspace_id, credential_ids, max_bump, daily_limit, new_skill_policy, updated_at, updated_by)
               VALUES ($1, $2, $3, $4, $5, clock_timestamp(), $6)
               ON CONFLICT (workspace_id) DO UPDATE SET
                 credential_ids = EXCLUDED.credential_ids, max_bump = EXCLUDED.max_bump,
                 daily_limit = EXCLUDED.daily_limit, new_skill_policy = EXCLUDED.new_skill_policy,
                 updated_at = GREATEST(clock_timestamp(), workspace_publishing_rules.updated_at + interval '1 millisecond'),
                 updated_by = EXCLUDED.updated_by
               RETURNING updated_at`,
              [
                workspaceId,
                rule.credentialIds,
                rule.maxBump,
                rule.dailyLimit,
                rule.newSkillPolicy,
                principal.userId,
              ],
            );
            if (!row)
              throw new Error("Publishing rule write did not return a timestamp");
            stored = {
              ...rule,
              updatedAt: row.updated_at.toISOString(),
              updatedBy: principal.userId,
            };
          } else {
            await client.query(
              "DELETE FROM workspace_publishing_rules WHERE workspace_id = $1",
              [workspaceId],
            );
          }
          await insertPrincipalAudit(client, principal, {
            ...(options.auditContext ? { auditContext: options.auditContext } : {}),
            eventType: stored
              ? "workspace.publishing_rule.updated"
              : "workspace.publishing_rule.removed",
            action: "skills:publish",
            requestId,
            resourceType: "workspace",
            resourceId: workspaceId,
            metadata: { previousRule, rule: stored },
          });
          await this.idempotency.complete(client, claim.identity, 200, {
            rule: stored,
          });
          return stored;
        },
        { fencingEpoch },
      );
    } catch (error) {
      await this.idempotency
        .release(claim.identity, fencingEpoch)
        .catch(() => undefined);
      throw error;
    }
  }
}
