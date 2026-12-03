import { afterEach, describe, expect, it, vi } from "vitest";
import {
  getContextBySlug,
  getContextKnowledge,
  listContextNotes,
} from "../../src/lib/contexts/api.js";

const workspaceId = "workspace:test";
const contextId = "context:test";
const context = { id: contextId, currentKnowledgeRevisionId: "knowledge:test" };

afterEach(() => vi.unstubAllGlobals());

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
    [
      "notes",
      { id: "note:test", currentRevisionId: "note-revision:test" },
      () => listContextNotes({ workspaceId, contextId }),
    ],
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
