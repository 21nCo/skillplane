import { SEMANTIC_BUMPS, type SemanticBump } from "./version.js";

interface PublishingLimit {
  readonly maxBump: SemanticBump;
  readonly dailyLimit: number | null;
}

type WorkspaceLimit = PublishingLimit & { readonly credentialIds: readonly string[] };
type SkillRule = PublishingLimit & { readonly credentialId: string };

type Policy<Rule> =
  | { readonly mode: "review_required" }
  | { readonly mode: "trusted_auto_publish"; readonly rules: readonly Rule[] };

/** What is left of a skill's own policy inside the workspace rule; the same object when nothing changes. */
export function effectiveAmendmentPolicy<Rule extends SkillRule>(
  policy: Policy<Rule>,
  rule: WorkspaceLimit | null,
): Policy<Rule> {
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

export function totalLimit(
  policy: Policy<PublishingLimit>,
  frame: WorkspaceLimit | null,
) {
  const sum =
    policy.mode === "trusted_auto_publish"
      ? policy.rules.reduce((used, rule) => used + (rule.dailyLimit ?? Infinity), 0)
      : 0;
  const limit = Math.min(sum, frame?.dailyLimit ?? Infinity);
  return Number.isFinite(limit) ? limit : null;
}

export function skillGains(
  policy: Policy<SkillRule>,
  before: WorkspaceLimit | null,
  after: WorkspaceLimit | null,
): boolean {
  if (policy.mode === "review_required") return false;
  const raised = policy.rules.some((entry) => {
    const single = { mode: "trusted_auto_publish", rules: [entry] } as const;
    const previous = effectiveAmendmentPolicy(single, before);
    const next = effectiveAmendmentPolicy(single, after);
    const oldEntry =
      previous.mode === "trusted_auto_publish" ? previous.rules[0] : undefined;
    const newEntry = next.mode === "trusted_auto_publish" ? next.rules[0] : undefined;
    return Boolean(
      newEntry &&
      (!oldEntry ||
        SEMANTIC_BUMPS.indexOf(newEntry.maxBump) >
          SEMANTIC_BUMPS.indexOf(oldEntry.maxBump) ||
        (newEntry.dailyLimit ?? Infinity) > (oldEntry.dailyLimit ?? Infinity)),
    );
  });
  return (
    raised ||
    (totalLimit(effectiveAmendmentPolicy(policy, after), after) ?? Infinity) >
      (totalLimit(effectiveAmendmentPolicy(policy, before), before) ?? Infinity)
  );
}
