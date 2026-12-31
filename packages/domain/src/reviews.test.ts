import type { R2BundleRepository } from "@skillplane/storage";
import type { Pool } from "pg";
import { expect, it, vi } from "vitest";
import type { IdempotencyStore } from "./idempotency.js";
import type { UserPrincipal } from "./principal.js";
import { AmendmentReviewService } from "./reviews.js";

const owner: UserPrincipal = {
  kind: "user",
  actorId: "test-owner",
  userId: "test-owner",
  sessionId: "test-session",
  workspaceId: "test-workspace",
  role: "owner",
};

function service() {
  const query = vi.fn();
  const controlQuery = vi.fn();
  const connect = vi.fn();
  return {
    query,
    controlQuery,
    connect,
    reviews: new AmendmentReviewService(
      { query, connect } as unknown as Pool,
      {} as R2BundleRepository,
      {} as IdempotencyStore,
      undefined,
      {
        controlPool: { query: controlQuery } as unknown as Pool,
        appAuthority: "https://app.test.example",
        cursorSecret: "test-waiting-cursor-secret-for-unit-tests",
      },
    ),
  };
}

it("preserves the full order key across pages and discloses only named decision fields", async () => {
  const { query, controlQuery, reviews } = service();
  const row = {
    review_id: "test-review",
    version_id: "test-version",
    base_version_id: "test-base",
    skill_id: "test-skill-id",
    slug: "test-skill",
    name: "Test skill",
    change_summary: "Test summary",
    proposed_bump: "patch",
    reason: "daily_limit_reached",
    decision_detail: {
      rule: { source: "workspace", index: null, other: "test-internal-rule" },
      maxBump: "patch",
      limit: {
        scope: "workspace",
        used: 5,
        allowed: 5,
        resetsAt: "2026-01-02T00:00:00.000Z",
        other: "test-internal-limit",
      },
      other: "test-internal-detail",
    },
    actor_type: "user",
    actor_id: "test-owner",
    agent: "test-agent",
    created_at: new Date("2026-01-01T00:00:00.000Z"),
    cursor_created_at: "2026-01-01T00:00:00.000123Z",
    updated_at: new Date("2026-01-01T01:00:00.000Z"),
    publishable: true,
    total: "2",
  };
  query
    .mockResolvedValueOnce({
      rows: [row, { ...row, review_id: "test-next-review" }],
    })
    .mockResolvedValueOnce({ rows: [{ total: "2", review_id: null }] });
  controlQuery.mockImplementation(async (sql: string) =>
    sql.includes("FROM workspaces")
      ? { rows: [{ slug: "test-workspace" }] }
      : { rows: [{ actor_type: "user", actor_id: owner.userId, name: "Test owner" }] },
  );

  const first = await reviews.listWaiting({ principal: owner, limit: 1 });
  expect(first).toMatchObject({
    total: 2,
    changes: [
      {
        reviewId: "test-review",
        canPublish: true,
        rule: { source: "workspace", index: null },
        sender: { name: "Test owner" },
        reviewUrl:
          "https://app.test.example/test-workspace/skills/test-skill/candidates/test-review",
      },
    ],
  });
  expect(JSON.stringify(first)).not.toMatch(/decision_detail|test-internal/u);
  const empty = await reviews.listWaiting({
    principal: owner,
    limit: 2,
    cursor: first.nextCursor,
  });
  expect(query.mock.calls[1]?.[1]).toEqual([
    owner.workspaceId,
    "2026-01-01T00:00:00.000123Z",
    "test-review",
    3,
  ]);
  expect(empty).toEqual({ changes: [], total: 2, nextCursor: null });
  await expect(
    reviews.listWaiting({
      principal: { ...owner, workspaceId: "test-other-workspace" },
      cursor: first.nextCursor,
    }),
  ).rejects.toMatchObject({ code: "CURSOR_FILTER_MISMATCH" });
});

it("validates page bounds and withdrawal length before opening a transaction or reading data", async () => {
  const { query, controlQuery, connect, reviews } = service();
  await expect(
    reviews.listWaiting({ principal: owner, limit: 101 }),
  ).rejects.toMatchObject({ code: "VALIDATION_FAILED", status: 400 });
  await expect(
    reviews.withdraw({
      principal: owner,
      reviewId: "test-review",
      reason: "x".repeat(1_980),
      idempotencyKey: "test-withdraw",
      requestId: "test-withdraw",
    }),
  ).rejects.toMatchObject({ code: "VALIDATION_FAILED", status: 400 });
  expect(query).not.toHaveBeenCalled();
  expect(controlQuery).not.toHaveBeenCalled();
  expect(connect).not.toHaveBeenCalled();
});
