import type { Pool, PoolClient } from "pg";
import { describe, expect, it, vi } from "vitest";
import { AmendmentPolicyService } from "./amendment-policy.js";
import { authorize, canPerform, WORKSPACE_ACTIONS } from "./authorization.js";
import { IdempotencyStore } from "./idempotency.js";
import {
  SERVICE_PRINCIPAL_SCOPES,
  type ServicePrincipal,
  type UserPrincipal,
} from "./principal.js";
import { WorkspacePublishingRuleService } from "./workspace-publishing-rule.js";

const service: ServicePrincipal = {
  kind: "service",
  actorId: "test-policy-key",
  servicePrincipalId: "test-policy-key",
  workspaceId: "test-workspace",
  role: "viewer",
  scopes: ["skills:policy"],
};
const owner: UserPrincipal = {
  kind: "user",
  actorId: "test-owner",
  userId: "test-owner",
  sessionId: "test-session",
  workspaceId: service.workspaceId,
  role: "owner",
};

describe("publishing policy access", () => {
  it("grants a viewer key only the new action and grants people their usual action", () => {
    expect(WORKSPACE_ACTIONS.filter((action) => canPerform(service, action))).toEqual(
      [],
    );
    expect(canPerform(service, "skills:policy")).toBe(true);
    expect(() => authorize(service, "skills:policy")).not.toThrow();
    expect(() => authorize({ ...service, scopes: [] }, "skills:policy")).toThrow(
      expect.objectContaining({ code: "AUTH_SCOPE_REQUIRED", status: 403 }),
    );
    expect(canPerform(owner, "skills:policy")).toBe(false);
    expect(canPerform(owner, "skills:publish")).toBe(true);
    expect(
      canPerform(
        { ...service, role: "admin", scopes: SERVICE_PRINCIPAL_SCOPES },
        "skills:publish",
      ),
    ).toBe(false);
  });

  it("writes the viewer key's own rule inside the locked frame and checks preconditions in the transaction", async () => {
    const previous = { mode: "review_required" };
    const requested = {
      mode: "trusted_auto_publish",
      rules: [
        {
          credentialId: service.servicePrincipalId,
          maxBump: "minor",
          dailyLimit: 5,
          requiredScopes: ["skills:amend"],
          allowedContextIds: [],
        },
      ],
    };
    const now = new Date("2026-01-01T00:00:00Z");
    const updatedAt = new Date("2026-01-01T00:00:00.001Z");
    let hasFrame = true;
    const query = vi.fn(async (sql: string) => {
      if (sql.includes("FROM workspace_publishing_rules"))
        return {
          rows: hasFrame
            ? [
                {
                  credential_ids: [service.servicePrincipalId],
                  max_bump: "minor",
                  daily_limit: 20,
                  new_skill_policy: previous,
                  updated_at: now,
                  updated_by: owner.userId,
                },
              ]
            : [],
        };
      if (sql.includes("FROM skills"))
        return { rows: [{ updated_at: now, amendment_policy: previous }] };
      if (sql.includes("FROM service_principals"))
        return { rows: [{ id: service.servicePrincipalId }] };
      if (sql.includes("UPDATE skills")) return { rows: [{ updated_at: updatedAt }] };
      return { rows: [] };
    });
    const client = { query, release: vi.fn() } as unknown as PoolClient;
    const pool = { connect: async () => client } as Pool;
    const idempotency = new IdempotencyStore(pool);
    vi.spyOn(idempotency, "claim").mockResolvedValue({
      state: "claimed",
      identity: {
        workspaceId: service.workspaceId,
        principalKey: service.actorId,
        operation: "test-policy",
        key: "test-policy-request",
        requestHash: "test-hash",
      },
    });
    const complete = vi.spyOn(idempotency, "complete").mockResolvedValue();
    vi.spyOn(idempotency, "release").mockResolvedValue();
    const policies = new AmendmentPolicyService(pool, idempotency);
    const input = {
      skillId: "test-skill",
      principal: service,
      requestId: "test-policy-request",
      idempotencyKey: "test-policy-request",
      policy: requested,
    };

    await expect(
      policies.update({ ...input, expectedPolicy: previous }),
    ).resolves.toEqual({
      policy: requested,
      updatedAt: updatedAt.toISOString(),
    });
    const statements = query.mock.calls.map(([sql]) => sql);
    expect(statements).toContain("SET TRANSACTION ISOLATION LEVEL SERIALIZABLE");
    const shared = statements.findIndex((sql) =>
      sql.includes("pg_advisory_xact_lock_shared"),
    );
    const frame = statements.findIndex((sql) => sql.includes("FOR SHARE"));
    const skill = statements.findIndex((sql) => sql.includes("FOR UPDATE"));
    expect(shared).toBeGreaterThan(-1);
    expect(frame).toBeGreaterThan(shared);
    expect(skill).toBeGreaterThan(frame);
    await expect(
      policies.update({ ...input, expectedPolicy: requested }),
    ).rejects.toMatchObject({
      code: "AMENDMENT_POLICY_CONFLICT",
      status: 409,
    });
    hasFrame = false;
    await expect(policies.update(input)).rejects.toMatchObject({
      code: "AMENDMENT_POLICY_DENIED",
      status: 403,
    });
    expect(complete).toHaveBeenCalledTimes(1);
  });

  it("uses one count query, reattributes moved rules and puts finite limits before unlimited", async () => {
    const row = (id: string, dailyLimit: number | null, name = id) => ({
      id,
      name,
      slug: id,
      amendment_policy: {
        mode: "trusted_auto_publish",
        rules: [
          {
            credentialId: service.servicePrincipalId,
            requiredScopes: ["skills:amend"],
            maxBump: "minor",
            allowedContextIds: [],
            dailyLimit,
          },
        ],
      },
    });
    const query = vi.fn(async (sql: string) => {
      if (sql.includes("FROM workspace_publishing_rules"))
        return {
          rows: [
            {
              credential_ids: [service.servicePrincipalId],
              max_bump: "minor",
              daily_limit: null,
              new_skill_policy: { mode: "review_required" },
              updated_at: new Date("2026-01-01T00:00:00Z"),
              updated_by: owner.userId,
            },
          ],
        };
      if (sql.includes("FROM skills"))
        return {
          rows: [
            row("test-full", 1),
            row("test-tied-b", 3, "Same name"),
            row("test-tied-a", 3, "Same name"),
            row("test-unlimited", null),
          ],
        };
      if (sql.includes("FROM skill_versions"))
        return {
          rows: [
            {
              skill_id: "test-full",
              rule_index: 1,
              created_by_actor_type: "service_principal",
              created_by_actor_id: service.servicePrincipalId,
              count: "1",
            },
            {
              skill_id: "test-unlimited",
              rule_index: 0,
              created_by_actor_type: "service_principal",
              created_by_actor_id: "test-former-key",
              count: "8",
            },
          ],
        };
      return { rows: [] };
    });
    const client = { query, release: vi.fn() } as unknown as PoolClient;
    const pool = { connect: async () => client } as Pool;
    const rules = new WorkspacePublishingRuleService(pool, new IdempotencyStore(pool));
    const cursorSecret = "test-usage-cursor-secret-for-unit-tests";
    const first = await rules.listSkills({ principal: owner, cursorSecret, limit: 2 });
    expect(first).toMatchObject({
      total: 4,
      aboveTotal: 0,
      nextCursor: expect.any(String),
      skills: [
        {
          skillId: "test-full",
          usedToday: 1,
          allowedToday: 1,
          rules: [{ index: 0, used: 1 }],
        },
        { skillId: "test-tied-a", usedToday: 0, allowedToday: 3 },
      ],
    });
    expect(
      query.mock.calls.filter(([sql]) => sql.includes("FROM skill_versions")),
    ).toHaveLength(1);
    if (!first.nextCursor) throw new Error("Expected a second page");
    const [body = "", ...signature] = first.nextCursor.split(".");
    const forged = btoa(
      atob(body.replaceAll("-", "+").replaceAll("_", "/")).replace(
        '"usedToday":0',
        '"usedToday":9',
      ),
    )
      .replaceAll("+", "-")
      .replaceAll("/", "_")
      .replace(/=+$/u, "");
    expect(forged).not.toBe(body);
    for (const [options, code] of [
      [{ cursor: [forged, ...signature].join(".") }, "CURSOR_INVALID"],
      [{ cursor: first.nextCursor, view: "above" }, "CURSOR_FILTER_MISMATCH"],
    ] as const)
      await expect(
        rules.listSkills({ principal: owner, cursorSecret, ...options }),
      ).rejects.toMatchObject({ code });
    const second = await rules.listSkills({
      principal: owner,
      cursorSecret,
      cursor: first.nextCursor,
      limit: 2,
    });
    expect(second).toMatchObject({
      total: 4,
      nextCursor: null,
      skills: [
        { skillId: "test-tied-b" },
        {
          skillId: "test-unlimited",
          usedToday: 8,
          allowedToday: null,
          rules: [{ index: 0, used: 0 }],
        },
      ],
    });
    expect(
      query.mock.calls.filter(([sql]) => sql.includes("FROM skill_versions")),
    ).toHaveLength(2);
  });
});
