import { expect, it, vi } from "vitest";
import { SkillSearchService } from "./search.js";

it("continues search with normalized filters and rejects a different workspace", async () => {
  const workspaceId = "workspace:test-workspace";
  const now = new Date("2026-08-01T00:00:00.000Z");
  const row = (id: string, score: string) => ({
    id,
    workspace_id: workspaceId,
    slug: id.slice("skill:".length),
    name: id,
    description: "Search result fixture",
    tags: ["fixture", "test"],
    visibility: "public",
    kind: "skill",
    current_published_version_id: "version:test-version",
    semantic_version: "1.0.0",
    content_digest: `sha256:${"a".repeat(64)}`,
    archived_at: null,
    created_at: now,
    updated_at: now,
    score,
  });
  const query = vi
    .fn()
    .mockResolvedValueOnce({
      rows: [row("skill:first", "900"), row("skill:second", "800")],
    })
    .mockResolvedValueOnce({ rows: [row("skill:second", "800")] });
  const control = {
    query: async () => ({ rows: [{ id: workspaceId, slug: "test" }] }),
  };
  const search = new SkillSearchService(
    { query } as never,
    "test-cursor-secret-do-not-use-in-production",
    control as never,
  );
  const first = await search.search({
    workspaceId,
    query: "  test   skills ",
    tags: ["test", "fixture", "test"],
    limit: 1,
    now,
  });
  expect(first.skills.map(({ id }) => id)).toEqual(["skill:first"]);
  expect(first.nextCursor).toBeTruthy();

  const nextOptions = {
    workspaceId,
    query: "test skills",
    tags: ["fixture", "test"],
    cursor: first.nextCursor,
    now,
  };
  const next = await search.search(nextOptions);
  expect(next.skills.map(({ id }) => id)).toEqual(["skill:second"]);
  expect(query.mock.calls[1]?.[1].slice(3, 5)).toEqual(["900", "skill:first"]);
  await expect(
    search.search({
      ...nextOptions,
      workspaceId: "workspace:other-test-workspace",
    }),
  ).rejects.toMatchObject({ code: "CURSOR_FILTER_MISMATCH" });
  expect(query).toHaveBeenCalledTimes(2);
});
