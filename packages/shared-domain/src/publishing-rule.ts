import { SEMANTIC_BUMPS, type SemanticBump } from "./version.js";

interface PublishingLimit {
  readonly maxBump: SemanticBump;
  readonly dailyLimit: number | null;
}

type Policy<Rule> =
  | { readonly mode: "review_required" }
  | { readonly mode: "trusted_auto_publish"; readonly rules: readonly Rule[] };

/** What is left of a skill's own policy inside the workspace rule; the same object when nothing changes. */
export function effectiveAmendmentPolicy<
  Rule extends PublishingLimit & { readonly credentialId: string },
>(
  policy: Policy<Rule>,
  rule: (PublishingLimit & { readonly credentialIds: readonly string[] }) | null,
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
