import { stableJson } from "@skillplane/storage";
import { createHash, createHmac } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  decodeSignedCursor,
  encodeSignedCursor,
  type SignedCursorScope,
} from "./signed-cursor.js";

const testSecret = "test-cursor-secret-do-not-use-in-production";
const now = new Date("2026-08-01T00:00:00.000Z");
const scope = {
  purpose: "skill_search",
  workspaceId: "workspace:test-workspace",
  filters: { visibility: ["public"], query: "test query" },
};
const boundary = { score: "500", id: "skill:test-skill" };

function changeFirstCharacter(value: string): string {
  return `${value.startsWith("A") ? "B" : "A"}${value.slice(1)}`;
}

describe("signed cursors", () => {
  it("round-trips a boundary with canonically equivalent filters", async () => {
    const cursor = await encodeSignedCursor(testSecret, scope, boundary, now);
    await expect(
      decodeSignedCursor(
        testSecret,
        cursor,
        {
          ...scope,
          filters: { query: "test query", visibility: ["public"] },
        },
        now,
      ),
    ).resolves.toEqual(boundary);
  });

  it("uses the same encoding when distinct Unicode keys appear in a different order", async () => {
    const first = { "\u00e9": "first", "e\u0301": "second" };
    const second = { "e\u0301": "second", "\u00e9": "first" };
    const firstScope = { ...scope, filters: first };
    const secondScope = { ...scope, filters: second };
    const token = await encodeSignedCursor(testSecret, firstScope, first, now);
    await expect(
      encodeSignedCursor(testSecret, secondScope, second, now),
    ).resolves.toBe(token);
    await expect(
      decodeSignedCursor(testSecret, token, secondScope, now),
    ).resolves.toEqual(second);
  });

  it("signs the boundary and time as supplied when encoding starts", async () => {
    const position = { revision: 2, ids: ["skill:test-skill"] };
    const clock = new Date(now);
    const pending = encodeSignedCursor(testSecret, scope, position, clock);
    position.revision = Infinity;
    position.ids.push("skill:another-test-skill");
    clock.setTime(0);

    await expect(
      decodeSignedCursor(testSecret, await pending, scope, now),
    ).resolves.toEqual({
      revision: 2,
      ids: ["skill:test-skill"],
    });
  });

  it("rejects changes to the signed body, signature, and token format", async () => {
    const cursor = await encodeSignedCursor(testSecret, scope, boundary, now);
    const [body, signature] = cursor.split(".") as [string, string];
    for (const altered of [
      `${changeFirstCharacter(body)}.${signature}`,
      `${body}.${changeFirstCharacter(signature)}`,
      `${cursor}.`,
      `${cursor}=`,
    ]) {
      await expect(
        decodeSignedCursor(testSecret, altered, scope, now),
      ).rejects.toMatchObject({
        code: "CURSOR_INVALID",
      });
    }
  });

  it("rejects reuse across a purpose, workspace, or set of filters", async () => {
    const cursor = await encodeSignedCursor(testSecret, scope, boundary, now);
    await expect(
      decodeSignedCursor(
        testSecret,
        cursor,
        {
          ...scope,
          purpose: "skills_list",
        },
        now,
      ),
    ).rejects.toMatchObject({ code: "CURSOR_INVALID" });

    for (const changed of [
      { ...scope, workspaceId: "workspace:another-test-workspace" },
      { ...scope, filters: { ...scope.filters, query: "different query" } },
    ]) {
      await expect(
        decodeSignedCursor(testSecret, cursor, changed, now),
      ).rejects.toMatchObject({
        code: "CURSOR_FILTER_MISMATCH",
      });
    }
  });

  it("rejects a cursor at the end of its 15-minute lifetime", async () => {
    const cursor = await encodeSignedCursor(testSecret, scope, boundary, now);
    const expiresAt = new Date(now.getTime() + 15 * 60 * 1_000);
    await expect(
      decodeSignedCursor(testSecret, cursor, scope, expiresAt),
    ).rejects.toMatchObject({
      code: "CURSOR_INVALID",
      message: "The cursor has expired",
    });
  });

  it.each([
    { kind: undefined },
    { date: new Date("2026-08-01T00:00:00.000Z") },
    { page: Infinity },
    { values: Array<string>(1) },
  ])("rejects unsupported filters from an untyped caller", async (filters) => {
    const untyped = { ...scope, filters } as unknown as SignedCursorScope;
    await expect(
      encodeSignedCursor(testSecret, untyped, boundary, now),
    ).rejects.toMatchObject({
      code: "CURSOR_INVALID",
      message: "Cursor filters must contain JSON scalars or lists of scalars",
    });
  });

  it("rejects a cursor signed with the previous MCP envelope and key", async () => {
    const legacyScope = {
      ...scope,
      purpose: "skills_list",
      filters: {
        workspaceId: scope.workspaceId,
        visibility: ["public"],
        state: "active",
      },
    };
    const filterHash = createHash("sha256")
      .update(stableJson(legacyScope.filters))
      .digest("base64url");
    const body = Buffer.from(
      stableJson({
        version: 1,
        purpose: legacyScope.purpose,
        filterHash,
        boundary: { pageCursor: "test-page-cursor" },
        expiresAt: now.getTime() + 15 * 60 * 1_000,
      }),
    );
    const signature = createHmac("sha256", testSecret).update(body).digest("base64url");
    const cursor = `${body.toString("base64url")}.${signature}`;
    await expect(
      decodeSignedCursor(testSecret, cursor, legacyScope, now),
    ).rejects.toMatchObject({
      code: "CURSOR_INVALID",
    });
  });
});
