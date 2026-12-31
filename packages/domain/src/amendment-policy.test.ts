import { describe, expect, it } from "vitest";
import { evaluateAmendmentPolicy, parseAmendmentPolicy } from "./amendment-policy.js";
import {
  countRuleAutoPublications,
  explainAmendmentDecision,
  type TrustedAutoPublishRule,
} from "./amendment-policy.js";

import type { PoolClient } from "pg";
import type { ServicePrincipal, UserPrincipal } from "./principal.js";

const service: ServicePrincipal = {
  kind: "service",
  actorId: "service-principal:trusted",
  servicePrincipalId: "service-principal:trusted",
  workspaceId: "workspace:one",
  role: "editor",
  scopes: ["skills:amend", "skills:read"],
};

const user: UserPrincipal = {
  kind: "user",
  actorId: "user:owner",
  userId: "user:owner",
  sessionId: "session:one",
  workspaceId: "workspace:one",
  role: "owner",
};

const policy = parseAmendmentPolicy({
  mode: "trusted_auto_publish",
  rules: [
    {
      credentialId: service.servicePrincipalId,
      requiredScopes: ["skills:amend"],
      maxBump: "minor",
      allowedContextIds: ["context:repo"],
      dailyLimit: 2,
    },
  ],
});

describe("amendment policy matrix", () => {
  it("defaults to review-required and never auto-publishes a human caller", () => {
    expect(
      evaluateAmendmentPolicy({
        policy: { mode: "review_required" },
        principal: service,
        proposedBump: "patch",
        sourceContextId: null,
        dailyPublicationCounts: new Map(),
      }),
    ).toMatchObject({
      outcome: "review_required",
      reason: "policy_requires_review",
    });
    expect(
      evaluateAmendmentPolicy({
        policy,
        principal: user,
        proposedBump: "patch",
        sourceContextId: "context:repo",
        dailyPublicationCounts: new Map(),
      }),
    ).toMatchObject({ outcome: "review_required", reason: "human_principal" });
  });

  it("auto-publishes only when credential, scopes, bump, context, and limit match", () => {
    expect(
      evaluateAmendmentPolicy({
        policy,
        principal: service,
        proposedBump: "minor",
        sourceContextId: "context:repo",
        dailyPublicationCounts: new Map([[0, 1]]),
      }),
    ).toEqual({
      outcome: "auto_publish",
      reason: "trusted_rule_matched",
      matchedRule: 0,
    });
  });

  it.each([
    ["major bump", { proposedBump: "major" as const }, "bump_exceeds_limit"],
    ["wrong context", { sourceContextId: "context:other" }, "context_not_allowed"],
    [
      "daily limit",
      { dailyPublicationCounts: new Map([[0, 2]]) },
      "daily_limit_reached",
    ],
  ])("routes %s to review without silent publication", (_label, override, reason) => {
    expect(
      evaluateAmendmentPolicy({
        policy,
        principal: service,
        proposedBump: "patch",
        sourceContextId: "context:repo",
        dailyPublicationCounts: new Map(),
        ...override,
      }),
    ).toMatchObject({ outcome: "review_required", reason });
  });
});

describe("workspace publishing explanation", () => {
  const now = new Date("2026-12-29T23:59:58Z");
  const workspaceRule = {
    credentialIds: [service.servicePrincipalId],
    maxBump: "patch" as const,
    dailyLimit: 5,
    newSkillPolicy: { mode: "review_required" as const },
  };
  const input = {
    policy,
    principal: service,
    proposedBump: "patch" as const,
    sourceContextId: "context:repo",
    dailyPublicationCounts: new Map<number, number>(),
    workspaceRule,
    now,
  };

  it("explains workspace refusals while retaining the published decision fields", () => {
    expect(explainAmendmentDecision({ ...input, proposedBump: "minor" })).toEqual({
      decision: {
        outcome: "review_required",
        reason: "bump_exceeds_limit",
        matchedRule: null,
      },
      detail: {
        rule: { source: "workspace", index: null },
        maxBump: "patch",
        limit: null,
      },
    });
    expect(
      explainAmendmentDecision({
        ...input,
        workspaceRule: { ...workspaceRule, credentialIds: ["test-other-key"] },
      }).detail.rule,
    ).toEqual({ source: "workspace", index: null });
  });

  it("explains a workspace denial even when the skill rule has already used its quota", () => {
    expect(
      explainAmendmentDecision({
        ...input,
        dailyPublicationCounts: new Map([[0, 2]]),
        workspaceRule: { ...workspaceRule, credentialIds: ["test-other-key"] },
      }),
    ).toMatchObject({
      decision: { outcome: "review_required", reason: "credential_not_trusted" },
      detail: { rule: { source: "workspace", index: null }, limit: null },
    });
  });

  it("uses written positions and reports the tighter remaining quota after publication", () => {
    if (policy.mode !== "trusted_auto_publish")
      throw new Error("Expected trusted policy fixture");
    const [rule] = policy.rules;
    if (!rule) throw new Error("Expected a rule in the policy fixture");
    const result = explainAmendmentDecision({
      ...input,
      policy: {
        mode: "trusted_auto_publish",
        rules: [{ ...rule, credentialId: "test-other-key" }, rule],
      },
      workspaceDailyCount: 4,
    });
    expect(result).toEqual({
      decision: {
        outcome: "auto_publish",
        reason: "trusted_rule_matched",
        matchedRule: 1,
      },
      detail: {
        rule: { source: "skill", index: 1 },
        maxBump: "minor",
        limit: {
          scope: "workspace",
          used: 5,
          allowed: 5,
          resetsAt: "2026-12-30T00:00:00.000Z",
        },
      },
    });
    expect(
      explainAmendmentDecision({
        ...input,
        workspaceDailyCount: 3,
      }).detail.limit?.scope,
    ).toBe("skill");
  });

  it("reports the skill limit when both applicable limits are exhausted", () => {
    expect(
      explainAmendmentDecision({
        ...input,
        dailyPublicationCounts: new Map([[0, 2]]),
        workspaceDailyCount: 5,
      }),
    ).toEqual({
      decision: {
        outcome: "review_required",
        reason: "daily_limit_reached",
        matchedRule: null,
      },
      detail: {
        rule: { source: "skill", index: 0 },
        maxBump: "minor",
        limit: {
          scope: "skill",
          used: 2,
          allowed: 2,
          resetsAt: "2026-12-30T00:00:00.000Z",
        },
      },
    });
  });
});

describe("daily count of a rule without a workspace rule", () => {
  const rule = (credentialId: string, dailyLimit: number): TrustedAutoPublishRule => ({
    credentialId,
    requiredScopes: ["skills:amend"],
    maxBump: "major",
    allowedContextIds: [],
    dailyLimit,
  });

  /** Publishes for every key until its change waits; `sent` holds what each key published today. */
  async function publishAll(
    rules: readonly TrustedAutoPublishRule[],
    sent: { key: string; index: number }[],
  ) {
    const client = {
      query: () =>
        Promise.resolve({
          rows: sent.map(({ key, index }) => ({
            rule_index: index,
            created_by_actor_type: "service_principal",
            created_by_actor_id: key,
            count: "1",
          })),
        }),
    } as unknown as PoolClient;
    for (const key of new Set(rules.map((entry) => entry.credentialId))) {
      for (;;) {
        const { matchedRule } = evaluateAmendmentPolicy({
          policy: { mode: "trusted_auto_publish", rules },
          principal: { ...service, actorId: key, servicePrincipalId: key },
          proposedBump: "patch",
          sourceContextId: null,
          dailyPublicationCounts: await countRuleAutoPublications(
            client,
            service.workspaceId,
            "skill:one",
            { rules },
          ),
        });
        if (matchedRule === null) break;
        sent.push({ key, index: matchedRule });
      }
    }
  }

  function arrangements(
    rules: readonly TrustedAutoPublishRule[],
  ): TrustedAutoPublishRule[][] {
    return rules.flatMap((entry, index) => {
      const rest = rules.filter((_, other) => other !== index);
      return [[entry], ...arrangements(rest).map((tail) => [entry, ...tail])];
    });
  }

  it("lets no key past its own number by any two moves or removals of rules", async () => {
    const all = arrangements([rule("key:a", 1), rule("key:b", 2), rule("key:c", 3)]);
    expect(all).toHaveLength(15);
    for (const first of all) {
      for (const second of all) {
        for (const third of all) {
          const sent: { key: string; index: number }[] = [];
          for (const rules of [first, second, third]) await publishAll(rules, sent);
          for (const { credentialId, dailyLimit } of [...first, ...second, ...third]) {
            expect(sent.filter(({ key }) => key === credentialId)).toHaveLength(
              dailyLimit ?? Infinity,
            );
          }
        }
      }
    }
  }, 60_000);
});
