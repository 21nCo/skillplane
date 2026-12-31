import type { PoolClient } from "pg";
import { expect, it, vi } from "vitest";
import type { AmendmentPolicy, TrustedAutoPublishRule } from "./amendment-policy.js";
import {
  effectiveAmendmentPolicy,
  isPolicyAboveRule,
  parseWorkspacePublishingRule,
  readWorkspacePublishingRule,
} from "./workspace-publishing-rule.js";

const review = { mode: "review_required" } as const;
const entry = {
  credentialId: "test-key",
  requiredScopes: ["skills:amend"],
  maxBump: "patch",
  allowedContextIds: [],
  dailyLimit: 4,
} as const satisfies TrustedAutoPublishRule;
const frame = {
  credentialIds: ["test-key"],
  maxBump: "minor",
  dailyLimit: 10,
  newSkillPolicy: review,
} as const;

function trusted(...rules: TrustedAutoPublishRule[]): AmendmentPolicy {
  return { mode: "trusted_auto_publish", rules };
}

it("parses a workspace rule with a starting policy inside its limits", () => {
  const rule = { ...frame, newSkillPolicy: trusted(entry) };
  expect(parseWorkspacePublishingRule(rule)).toEqual(rule);
  expect(
    parseWorkspacePublishingRule({ ...frame, dailyLimit: null }).dailyLimit,
  ).toBeNull();
});

it.each(
  [
    null,
    [],
    { ...frame, extra: true },
    { ...frame, credentialIds: [] },
    { ...frame, credentialIds: [null] },
    { ...frame, credentialIds: ["  "] },
    { ...frame, credentialIds: Array.from({ length: 51 }, (_, i) => `test-key-${i}`) },
    { ...frame, maxBump: ["patch"] },
    { ...frame, dailyLimit: undefined },
    { ...frame, dailyLimit: 0 },
    { ...frame, dailyLimit: 1.5 },
    { ...frame, dailyLimit: 10_001 },
    { ...frame, newSkillPolicy: { ...review, extra: true } },
    { ...frame, newSkillPolicy: trusted({ ...entry, credentialId: "test-other-key" }) },
    { ...frame, newSkillPolicy: trusted({ ...entry, maxBump: "major" }) },
    { ...frame, newSkillPolicy: trusted({ ...entry, dailyLimit: 11 }) },
    { ...frame, newSkillPolicy: trusted({ ...entry, dailyLimit: null }) },
    {
      ...frame,
      newSkillPolicy: trusted({ ...entry, allowedContextIds: ["test-context"] }),
    },
  ].map((value) => ({ value })),
)("rejects invalid rules with PUBLISHING_RULE_INVALID", ({ value }) => {
  expect(() => parseWorkspacePublishingRule(value)).toThrowError(
    expect.objectContaining({ code: "PUBLISHING_RULE_INVALID", status: 400 }),
  );
});

it("drops unnamed keys, caps bump and limit, and preserves restrictions and order", () => {
  const bounded = { ...entry, dailyLimit: 5 };
  const unbounded = {
    ...entry,
    allowedContextIds: ["test-context"],
    maxBump: "major",
    dailyLimit: null,
  } as const;
  const policy = trusted(
    bounded,
    { ...entry, credentialId: "test-other-key" },
    unbounded,
  );
  expect(effectiveAmendmentPolicy(policy, frame)).toEqual(
    trusted(bounded, { ...unbounded, maxBump: "minor", dailyLimit: 10 }),
  );
  expect(isPolicyAboveRule(policy, frame)).toBe(true);
  expect(
    effectiveAmendmentPolicy(
      trusted({ ...entry, credentialId: "test-other-key" }),
      frame,
    ),
  ).toEqual(review);
});

it("preserves compliant policies and the current behavior without a workspace rule", () => {
  const policy = trusted(entry, { ...entry, dailyLimit: 10 });
  expect(effectiveAmendmentPolicy(policy, frame)).toEqual(policy);
  expect(isPolicyAboveRule(policy, frame)).toBe(false);
  expect(effectiveAmendmentPolicy(review, frame)).toEqual(review);
  expect(isPolicyAboveRule(review, frame)).toBe(false);
  const unlimited = trusted({ ...entry, dailyLimit: null });
  expect(effectiveAmendmentPolicy(unlimited, { ...frame, dailyLimit: null })).toEqual(
    unlimited,
  );
  expect(effectiveAmendmentPolicy(policy, null)).toEqual(policy);
  expect(isPolicyAboveRule(policy, null)).toBe(false);
});

it("reads a stored rule with its editor and takes the requested locks in order", async () => {
  const updatedAt = new Date("2026-12-29T00:00:00.000Z");
  const query = vi
    .fn()
    .mockResolvedValueOnce({ rows: [] })
    .mockResolvedValueOnce({ rows: [] })
    .mockResolvedValueOnce({
      rows: [
        {
          credential_ids: frame.credentialIds,
          max_bump: frame.maxBump,
          daily_limit: frame.dailyLimit,
          new_skill_policy: frame.newSkillPolicy,
          updated_at: updatedAt,
          updated_by: "test-user",
        },
      ],
    });
  const client = { query } as unknown as PoolClient;
  await expect(
    readWorkspacePublishingRule(client, "test-workspace", { lock: "share" }),
  ).resolves.toEqual({
    ...frame,
    updatedAt: updatedAt.toISOString(),
    updatedBy: "test-user",
  });
  expect(query).toHaveBeenNthCalledWith(
    1,
    expect.stringContaining("pg_advisory_xact_lock_shared"),
    ["publishing-rule:test-workspace"],
  );
  expect(query).toHaveBeenNthCalledWith(
    2,
    expect.stringMatching(/regional_workspace_migration_fences.*FOR SHARE/su),
    ["test-workspace"],
  );
  expect(query).toHaveBeenNthCalledWith(
    3,
    expect.stringMatching(/workspace_publishing_rules.*FOR SHARE/su),
    ["test-workspace"],
  );
});

it("returns null for a missing rule, with no lock by default", async () => {
  const query = vi.fn().mockResolvedValue({ rows: [] });
  await expect(
    readWorkspacePublishingRule({ query } as unknown as PoolClient, "test-workspace"),
  ).resolves.toBeNull();
  expect(query).toHaveBeenCalledOnce();
  expect(query.mock.calls[0]?.[0]).not.toContain("FOR SHARE");
});
