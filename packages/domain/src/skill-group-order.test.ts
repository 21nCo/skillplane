import { describe, expect, it } from "vitest";
import type { Pool } from "pg";
import type { Principal } from "./principal.js";
import {
  GROUP_LIST_CURSOR_MAX,
  SkillGroupService,
  decodeGroupListCursor,
  encodeGroupListCursor,
} from "./skill-groups.js";

const viewer: Principal = {
  kind: "user",
  role: "viewer",
  actorId: "user-test",
  userId: "user-test",
  sessionId: "session-test",
  workspaceId: "workspace-test",
};

function row(id: string, name: string) {
  const at = new Date("2026-01-01T00:00:00Z");
  return {
    id,
    workspace_id: "workspace-test",
    name,
    description: "",
    creation_hash: "hash",
    revision: 1,
    archived_at: null,
    created_at: at,
    updated_at: at,
  };
}

describe("group list order and cursor", () => {
  it("round-trips the boundary id and name, including the longest multi-byte name", () => {
    const group = { id: "group:test-1", name: "ü".repeat(120) };
    const cursor = encodeGroupListCursor(group);
    expect(cursor).toMatch(/^[A-Za-z0-9_-]+$/u);
    expect(cursor.length).toBeLessThanOrEqual(GROUP_LIST_CURSOR_MAX);
    expect(decodeGroupListCursor(cursor)).toEqual(group);
    expect(
      decodeGroupListCursor(encodeGroupListCursor({ id: "g", name: "A b" })),
    ).toEqual({ id: "g", name: "A b" });
  });

  it("rejects cursors that are not an encoded id and name", () => {
    const encode = (text: string) =>
      btoa(text).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/u, "");
    for (const bad of [
      "group:test-1",
      "not a cursor",
      encode("no-separator"),
      encode("\nname-without-id"),
      encode("id-without-name\n"),
      encode("id\nname\nextra"),
      encode("id\n\xff"),
      encode("id\nname\0"),
      encode("id\0\nname"),
    ])
      expect(() => decodeGroupListCursor(bad), bad).toThrow("Invalid group page");
  });

  it("orders by lower-cased name then id and pages from the encoded boundary", async () => {
    const calls: { sql: string; params: unknown[] }[] = [];
    const rows = [
      row("group:b", "alpha"),
      row("group:a", "Beta"),
      row("group:c", "gamma"),
    ];
    const pool = {
      async query(sql: string, params: unknown[]) {
        calls.push({ sql, params });
        return { rows };
      },
    } as unknown as Pool;
    const service = new SkillGroupService(pool);
    const first = await service.list(viewer, { limit: 2 });
    expect(first.groups.map((g) => g.id)).toEqual(["group:b", "group:a"]);
    expect(first.nextCursor).not.toBeNull();
    expect(decodeGroupListCursor(first.nextCursor ?? "")).toEqual({
      id: "group:a",
      name: "Beta",
    });
    expect(calls[0]?.sql).toContain("ORDER BY lower(g.name),g.id");
    expect(calls[0]?.params[2]).toBeNull();
    await service.list(viewer, { limit: 2, cursor: first.nextCursor });
    expect(calls[1]?.sql).toContain("(lower(g.name),g.id)>(lower($3::text),$7::text)");
    expect(calls[1]?.params[2]).toBe("Beta");
    expect(calls[1]?.params[6]).toBe("group:a");
  });

  it("rejects an invalid cursor before touching storage", async () => {
    const pool = {
      query() {
        throw Error("Storage touched");
      },
    } as unknown as Pool;
    const service = new SkillGroupService(pool);
    await expect(service.list(viewer, { cursor: "group:test-1" })).rejects.toThrow(
      "Invalid group page",
    );
    await expect(
      service.list(viewer, { cursor: "a".repeat(GROUP_LIST_CURSOR_MAX + 1) }),
    ).rejects.toThrow("Invalid group page");
  });
});
