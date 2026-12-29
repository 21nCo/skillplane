import type { Pool, PoolClient } from "pg";
import {
  listDailyAutoPublicationCounts,
  parseAmendmentPolicy,
  type AmendmentPolicy,
} from "./amendment-policy.js";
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
  // The advisory lock comes after the snapshot, and a first rule is a row that an older snapshot
  // cannot see. The workspace's fence row is there before any rule: a save writes it with its own
  // values, so a transaction with an older snapshot fails here with 40001 and is tried again.
  await client.query(
    mode === "share"
      ? `SELECT 1 FROM regional_workspace_migration_fences WHERE workspace_id = $1 FOR SHARE`
      : `INSERT INTO regional_workspace_migration_fences (workspace_id, source_epoch, active_epoch)
         VALUES ($1, 0, 1)
         ON CONFLICT (workspace_id) DO UPDATE SET workspace_id = EXCLUDED.workspace_id`,
    [workspaceId],
  );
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

type ListView = "use" | "above";

interface UsageSortKey {
  readonly skillId: string;
  readonly name: string;
  readonly usedToday: number;
  readonly allowedToday: number | null;
}

interface UsageCursor extends UsageSortKey {
  readonly workspaceId: string;
  readonly view: ListView;
}

function compareUsage(a: UsageSortKey, b: UsageSortKey): number {
  if (a.allowedToday !== null && b.allowedToday !== null) {
    const fullness = (key: UsageSortKey, allowed: number) =>
      allowed === 0 ? (key.usedToday === 0 ? 0 : Infinity) : key.usedToday / allowed;
    const aFullness = fullness(a, a.allowedToday);
    const bFullness = fullness(b, b.allowedToday);
    if (aFullness !== bFullness) return aFullness > bFullness ? -1 : 1;
  } else if (a.allowedToday !== b.allowedToday) {
    return a.allowedToday === null ? 1 : -1;
  }
  const byUsageAndName = b.usedToday - a.usedToday || a.name.localeCompare(b.name);
  if (byUsageAndName !== 0 || a.skillId === b.skillId) return byUsageAndName;
  return a.skillId < b.skillId ? -1 : 1;
}

function decodeUsageCursor(
  value: string,
  workspaceId: string,
  view: ListView,
): UsageCursor {
  try {
    if (!/^[A-Za-z0-9_-]{1,4096}$/u.test(value)) throw new Error();
    const bytes = Uint8Array.from(
      atob(value.replaceAll("-", "+").replaceAll("_", "/")),
      (character) => character.charCodeAt(0),
    );
    const cursor = JSON.parse(
      new TextDecoder("utf-8", { fatal: true }).decode(bytes),
    ) as Partial<UsageCursor> | null;
    if (
      cursor?.workspaceId === workspaceId &&
      cursor.view === view &&
      typeof cursor.skillId === "string" &&
      typeof cursor.name === "string" &&
      typeof cursor.usedToday === "number" &&
      Number.isSafeInteger(cursor.usedToday) &&
      cursor.usedToday >= 0 &&
      (cursor.allowedToday === null ||
        (typeof cursor.allowedToday === "number" &&
          Number.isSafeInteger(cursor.allowedToday) &&
          cursor.allowedToday >= 0))
    ) {
      return {
        workspaceId,
        view,
        skillId: cursor.skillId,
        name: cursor.name,
        usedToday: cursor.usedToday,
        allowedToday: cursor.allowedToday,
      };
    }
  } catch {
    // Invalid encodings use the same fault as invalid cursor fields.
  }
  throw new DomainError("CURSOR_INVALID", "Publishing rule cursor is invalid", 400);
}

function encodeUsageCursor(cursor: UsageCursor): string {
  const bytes = new TextEncoder().encode(JSON.stringify(cursor));
  return btoa(String.fromCharCode(...bytes))
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replace(/=+$/u, "");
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

  async listSkills(options: {
    readonly principal: Principal;
    readonly view?: string;
    readonly limit?: number;
    readonly cursor?: string;
  }) {
    const { principal, view = "use", limit = 20 } = options;
    authorize(principal, "skills:read");
    if (view !== "use" && view !== "above") {
      throw new DomainError("VALIDATION_FAILED", "view must be use or above", 400, {
        field: "view",
      });
    }
    if (!Number.isInteger(limit) || limit < 1 || limit > 100) {
      throw new DomainError("VALIDATION_FAILED", "limit must be 1 to 100", 400, {
        field: "limit",
      });
    }
    const { workspaceId } = principal;
    const cursor =
      options.cursor === undefined
        ? null
        : decodeUsageCursor(options.cursor, workspaceId, view);
    return withDomainTransaction(
      this.pool,
      "workspace.publishing_rule.list_skills",
      async ({ client }) => {
        const rule = await readRule(client, workspaceId);
        const { rows } = await client.query<{
          id: string;
          slug: string;
          name: string;
          amendment_policy: unknown;
        }>(
          `SELECT id, slug, name, amendment_policy FROM skills
          WHERE workspace_id = $1 AND archived_at IS NULL`,
          [workspaceId],
        );
        const countsFor = await listDailyAutoPublicationCounts(
          client,
          workspaceId,
          rows.map((row) => row.id),
        );
        const allSkills = rows.map((row) => {
          const policy = parseAmendmentPolicy(row.amendment_policy);
          const effectivePolicy = effectiveAmendmentPolicy(policy, rule);
          const writtenRules =
            policy.mode === "trusted_auto_publish" ? policy.rules : [];
          const { usedToday, ruleCounts } = countsFor(
            row.id,
            rule ? writtenRules : undefined,
          );
          const survivingPositions = writtenRules.flatMap((entry, index) =>
            !rule || rule.credentialIds.includes(entry.credentialId) ? [index] : [],
          );
          const effectiveRules =
            effectivePolicy.mode === "trusted_auto_publish"
              ? effectivePolicy.rules
              : [];
          const rules = survivingPositions.flatMap((index, position) => {
            const entry = effectiveRules[position];
            if (!entry) return [];
            return [
              {
                index,
                credentialId: entry.credentialId,
                maxBump: entry.maxBump,
                used: ruleCounts.get(index) ?? 0,
                allowed: entry.dailyLimit,
              },
            ];
          });
          const skillLimit = rules.reduce(
            (sum, entry) => sum + (entry.allowed ?? Infinity),
            0,
          );
          const allowedToday = Math.min(skillLimit, rule?.dailyLimit ?? Infinity);
          return {
            skillId: row.id,
            slug: row.slug,
            name: row.name,
            policy,
            effectivePolicy,
            above: effectivePolicy !== policy,
            usedToday,
            allowedToday: Number.isFinite(allowedToday) ? allowedToday : null,
            rules,
          };
        });
        const above = allSkills.filter((skill) => skill.above);
        const selected = view === "above" ? above : allSkills;
        const page = selected
          .filter((skill) => !cursor || compareUsage(skill, cursor) > 0)
          .sort(compareUsage)
          .slice(0, limit + 1);
        const skills = page.slice(0, limit);
        const boundary = page.length > limit ? skills.at(-1) : undefined;
        return {
          skills,
          total: selected.length,
          aboveTotal: above.length,
          nextCursor: boundary
            ? encodeUsageCursor({
                workspaceId,
                view,
                skillId: boundary.skillId,
                name: boundary.name,
                usedToday: boundary.usedToday,
                allowedToday: boundary.allowedToday,
              })
            : null,
        };
      },
    );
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
