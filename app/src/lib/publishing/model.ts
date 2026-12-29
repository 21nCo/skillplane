import { effectiveAmendmentPolicy as capPolicy } from "@skillplane/shared-domain/publishing-rule";
import type { AmendmentPolicy, SemanticBump } from "$lib/skills/types.js";

export interface AccessKey {
  readonly id: string;
  readonly name: string;
  readonly revokedAt: string | null;
  readonly expiresAt: string | null;
  readonly lastUsedAt: string | null;
}

export interface RuleLimit {
  readonly maxBump: SemanticBump;
  readonly dailyLimit: number | null;
}

export interface WorkspaceLimit extends RuleLimit {
  readonly credentialIds: readonly string[];
}

export interface WorkspaceRule extends WorkspaceLimit {
  readonly newSkillPolicy: AmendmentPolicy;
}

export interface StoredWorkspaceRule extends WorkspaceRule {
  readonly updatedAt: string;
  readonly updatedBy: string;
}

export interface SkillUse {
  readonly skillId: string;
  readonly slug: string;
  readonly name: string;
  readonly policy: AmendmentPolicy;
  readonly effectivePolicy: AmendmentPolicy;
  readonly above: boolean;
  readonly usedToday: number;
  readonly allowedToday: number | null;
  readonly rules: readonly {
    readonly index: number;
    readonly credentialId: string;
    readonly active?: boolean;
    readonly maxBump: SemanticBump;
    readonly used: number;
    readonly allowed: number | null;
  }[];
}

export interface WaitingChange {
  readonly reviewId: string;
  readonly skill: { readonly id: string; readonly slug: string; readonly name: string };
  readonly summary: string;
  readonly proposedBump: SemanticBump | null;
  readonly reason: string | null;
  readonly maxBump: SemanticBump | null;
  readonly limit: { readonly allowed: number } | null;
  readonly sender: { readonly name: string | null };
  readonly createdAt: string;
  readonly reviewUrl: string;
  readonly canPublish: boolean;
}

const ORDER: Record<SemanticBump, number> = { patch: 0, minor: 1, major: 2 };
export const REVIEW_REQUIRED = { mode: "review_required" } as const;

export const BUMP_OPTIONS = [
  { value: "patch", label: "Patch only" },
  { value: "minor", label: "Patch or minor" },
  { value: "major", label: "Up to major" },
] as const;

export const NEW_SKILL_OPTIONS = [
  { value: "review", label: "Every change waits for a person" },
  { value: "workspace", label: "The workspace rule" },
  { value: "own", label: "A stricter rule" },
] as const;

export type NewSkillStart = (typeof NEW_SKILL_OPTIONS)[number]["value"] | "custom";

export const higherLimit = (next: number | null, before: number | null) =>
  before !== null && (next === null || next > before);

export const higherBump = (next: SemanticBump, before: SemanticBump) =>
  ORDER[next] > ORDER[before];

export function isActiveKey(key: AccessKey, now = Date.now()): boolean {
  return !key.revokedAt && (!key.expiresAt || Date.parse(key.expiresAt) > now);
}

export function canChangeRule(role: string): boolean {
  return role === "admin" || role === "owner";
}

export { capPolicy };

/** Compares by content: the database returns the fields of a policy in its own order. */
export function sameContent(left: unknown, right: unknown): boolean {
  const text = (value: unknown) =>
    JSON.stringify(value, (_key, entry: unknown) =>
      entry && typeof entry === "object" && !Array.isArray(entry)
        ? Object.fromEntries(Object.entries(entry).sort(([a], [b]) => (a < b ? -1 : 1)))
        : entry,
    );
  return text(left) === text(right);
}

export function policyRules(policy: AmendmentPolicy) {
  return policy.mode === "trusted_auto_publish" ? policy.rules : [];
}

export function uniformPolicy(
  limit: WorkspaceLimit,
  values: RuleLimit = limit,
): AmendmentPolicy {
  const policy: AmendmentPolicy = {
    mode: "trusted_auto_publish",
    rules: limit.credentialIds.map((credentialId) => ({
      credentialId,
      requiredScopes: ["skills:amend"],
      allowedContextIds: [],
      maxBump: values.maxBump,
      dailyLimit: values.dailyLimit,
    })),
  };
  return capPolicy(policy, limit);
}

export function startingMode(rule: WorkspaceRule): NewSkillStart {
  const entries = policyRules(rule.newSkillPolicy);
  const first = entries.at(0);
  if (!first) return "review";
  const uniform =
    entries.length === rule.credentialIds.length &&
    new Set(entries.map((entry) => entry.credentialId)).size === entries.length &&
    entries.every(
      (entry) =>
        rule.credentialIds.includes(entry.credentialId) &&
        entry.maxBump === first.maxBump &&
        entry.dailyLimit === first.dailyLimit &&
        entry.allowedContextIds.length === 0 &&
        entry.requiredScopes.length === 1 &&
        entry.requiredScopes[0] === "skills:amend",
    );
  if (!uniform) return "custom";
  return first.maxBump === rule.maxBump && first.dailyLimit === rule.dailyLimit
    ? "workspace"
    : "own";
}

export function totalLimit(policy: AmendmentPolicy, frame: WorkspaceLimit | null) {
  const sum = policyRules(policy).reduce(
    (sum, rule) => sum + (rule.dailyLimit ?? Infinity),
    0,
  );
  const limit = Math.min(sum, frame?.dailyLimit ?? Infinity);
  return Number.isFinite(limit) ? limit : null;
}

export function skillGains(skill: SkillUse, next: WorkspaceLimit | null): boolean {
  const written = policyRules(skill.policy);
  const effective = policyRules(skill.effectivePolicy);
  const remaining = [...effective];
  // The service preserves written order and only removes rules for disallowed keys.
  const gains = written.some((entry) => {
    const before =
      remaining[0]?.credentialId === entry.credentialId ? remaining.shift() : undefined;
    const after = policyRules(
      capPolicy({ mode: "trusted_auto_publish", rules: [entry] }, next),
    ).at(0);
    return (
      after &&
      (!before ||
        higherBump(after.maxBump, before.maxBump) ||
        higherLimit(after.dailyLimit, before.dailyLimit))
    );
  });
  return (
    gains ||
    higherLimit(totalLimit(capPolicy(skill.policy, next), next), skill.allowedToday)
  );
}

export const perDay = (limit: number | null) =>
  limit === null ? "no daily limit" : `${String(limit)} a day`;

export function ruleText(rule: RuleLimit): string {
  return `Up to ${rule.maxBump}, ${perDay(rule.dailyLimit)}`;
}

export const limitReached = (used: number, allowed: number | null) =>
  allowed !== null && allowed > 0 && used >= allowed;

/**
 * How many changes can publish today. The skill's count includes keys that were replaced since, so
 * it can pass the limit of the keys that are left while these still have room.
 */
export function allowedNow(row: SkillUse, workspaceLimit: number | null) {
  const { usedToday, allowedToday, rules } = row;
  if (!rules.length) return allowedToday;
  const active = rules.filter((rule) => rule.active !== false);
  if (!active.length) return 0;
  const left = active.reduce(
    (sum, rule) => sum + Math.max(0, (rule.allowed ?? Infinity) - rule.used),
    0,
  );
  const room = Math.min(left, (workspaceLimit ?? Infinity) - usedToday);
  if (room <= 0) return Math.min(allowedToday ?? Infinity, usedToday);
  return Number.isFinite(room) ? usedToday + room : null;
}

export function useText(
  used: number,
  allowed: number | null,
  reset = dayStart(),
): string {
  if (allowed === 0)
    return used ? `Every change waits · ${String(used)} today` : "Every change waits";
  if (allowed === null) return `${String(used)} today, no daily limit`;
  const count =
    used > allowed
      ? `${String(used)} today, limit ${String(allowed)}`
      : `${String(used)} of ${String(allowed)} today`;
  return limitReached(used, allowed)
    ? `${count}, again from ${reset} (00:00 UTC)`
    : count;
}

export function keyName(id: string, keys: readonly AccessKey[]): string {
  const key = keys.find((entry) => entry.id === id);
  if (!key) return "an access key";
  const ended = key.revokedAt ? " (revoked)" : isActiveKey(key) ? "" : " (expired)";
  return `‘${key.name}’${ended}`;
}

export function joinNames(names: readonly string[]): string {
  return names.length < 2
    ? (names[0] ?? "")
    : `${names.slice(0, -1).join(", ")} and ${names.at(-1) ?? ""}`;
}

export function keyNames(ids: readonly string[], keys: readonly AccessKey[]): string {
  return joinNames(ids.map((id) => keyName(id, keys)));
}

export function policyText(
  policy: AmendmentPolicy,
  keys: readonly AccessKey[],
  showKeys = false,
) {
  const rules = policyRules(policy);
  if (!rules.length) return "Every change waits";
  return rules
    .map((entry) =>
      showKeys || rules.length > 1
        ? `${keyName(entry.credentialId, keys)} · ${ruleText(entry)}`
        : ruleText(entry),
    )
    .join("\n");
}

export function keyUseText(key: AccessKey, chosen: boolean, now?: number): string {
  const used = key.lastUsedAt ? `, used ${ageText(key.lastUsedAt, now)} ago` : "";
  return chosen
    ? `Publishes by itself${used}. Choose to stop`
    : `Waits for a person${used}`;
}

export function newSkillText(rule: WorkspaceRule, keys: readonly AccessKey[]): string {
  const mode = startingMode(rule);
  if (mode === "review") return "every change waits for a person";
  if (mode === "workspace") return "the workspace rule";
  if (mode === "custom") return policyText(rule.newSkillPolicy, keys, true);
  const first = policyRules(rule.newSkillPolicy).at(0);
  return first ? ruleText(first).toLowerCase() : "every change waits for a person";
}

export interface RuleChange {
  readonly field: string;
  readonly before: string;
  readonly after: string;
}

export function raises(
  before: WorkspaceRule,
  next: WorkspaceRule,
  keys: readonly AccessKey[],
) {
  const changes: RuleChange[] = [];
  if (next.credentialIds.some((id) => !before.credentialIds.includes(id)))
    changes.push({
      field: "Keys",
      before: keyNames(before.credentialIds, keys),
      after: keyNames(next.credentialIds, keys),
    });
  if (higherBump(next.maxBump, before.maxBump))
    changes.push({
      field: "Largest step",
      before: `Up to ${before.maxBump}`,
      after: `Up to ${next.maxBump}`,
    });
  if (higherLimit(next.dailyLimit, before.dailyLimit))
    changes.push({
      field: "Each skill, each day",
      before: before.dailyLimit === null ? "No daily limit" : String(before.dailyLimit),
      after: next.dailyLimit === null ? "No daily limit" : String(next.dailyLimit),
    });
  return changes;
}

export function reasonText(change: WaitingChange): string {
  switch (change.reason) {
    case "daily_limit_reached":
      return change.limit
        ? `The limit of ${String(change.limit.allowed)} a day was reached`
        : "The daily limit was reached";
    case "bump_exceeds_limit":
      return change.maxBump && change.proposedBump
        ? `A ${change.proposedBump} change. The rule ended at ${change.maxBump}`
        : "The change was above the allowed step";
    case "credential_not_trusted":
      return change.sender.name
        ? `The key ‘${change.sender.name}’ was not allowed`
        : "The key was not allowed";
    case "policy_requires_review":
      return "Every change to this skill waits";
    case "human_principal":
      return "Sent by a person";
    case "scope_requirement_not_met":
      return "The key lacks a right it needs";
    case "context_not_allowed":
      return "From a context that is not allowed";
    default:
      return "Waiting for a person";
  }
}

export function ageText(createdAt: string, now = Date.now()): string {
  const hours = (now - Date.parse(createdAt)) / 3_600_000;
  if (hours < 1) return "under an hour";
  if (hours < 24) return `${String(Math.floor(hours))} ${hours < 2 ? "hour" : "hours"}`;
  const days = Math.floor(hours / 24);
  return `${String(days)} ${days === 1 ? "day" : "days"}`;
}

export function dayStart(now = new Date(), timeZone?: string): string {
  const next = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + 1);
  return new Intl.DateTimeFormat("en-GB", {
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
    timeZone,
  }).format(next);
}
