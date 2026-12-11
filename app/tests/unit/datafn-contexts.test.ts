import { afterEach, describe, expect, it, vi } from "vitest";
import {
  getContextBySlug,
  getContextKnowledge,
  listKnowledgeHistory,
  listNoteHistory,
} from "../../src/lib/contexts/api.js";

const workspaceId = "workspace:test";
const contextId = "context:test";
const context = { id: contextId, currentKnowledgeRevisionId: "knowledge:test" };

afterEach(() => vi.unstubAllGlobals());

describe("full revision histories", () => {
  it.each([
    ["knowledge", () => listKnowledgeHistory(workspaceId, contextId)],
    ["notes", () => listNoteHistory(workspaceId, "note:test")],
  ] as const)(
    "reads %s history in one request beyond the DataFn request allowance",
    async (_, read) => {
      const items = Array.from({ length: 12_001 }, (_, index) => ({
        revision: 12_001 - index,
      }));
      const fetchMock = vi
        .fn<typeof fetch>()
        .mockResolvedValue(Response.json({ ok: true, result: { data: [{ items }] } }));
      vi.stubGlobal("fetch", fetchMock);

      await expect(read()).resolves.toEqual(items);
      expect(fetchMock).toHaveBeenCalledTimes(1);
    },
  );
});

describe("current context revisions", () => {
  it.each([
    [
      "context detail",
      context,
      () =>
        getContextBySlug({
          workspaceId,
          skillId: "skill:test",
          contextSlug: "test",
        }),
    ],
    ["current knowledge", context, () => getContextKnowledge(workspaceId, contextId)],
  ] as const)(
    "reports an unavailable projection when loading %s",
    async (_, row, read) => {
      vi.stubGlobal(
        "fetch",
        vi
          .fn()
          .mockResolvedValue(
            Response.json({ ok: true, result: { data: [row], nextCursor: null } }),
          ),
      );
      await expect(read()).rejects.toThrow("could not load the current revision");
    },
  );
});
