import type { PoolClient } from "pg";
import { parseAmendmentPolicy, type AmendmentPolicy } from "./amendment-policy.js";
import { DomainError, type DomainErrorCode } from "./errors.js";
import { SEMANTIC_BUMPS, type SemanticBump } from "./skill-versions.js";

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
  throw new DomainError("PUBLISHING_RULE_INVALID" as DomainErrorCode, message, 400, {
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
      WHERE workspace_id = $1${options.lock === "share" ? " FOR SHARE" : ""}`,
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
