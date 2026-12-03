import { describe, expect, it, vi } from "vitest";
import { readDatafnPages } from "../../src/lib/datafn/page.js";

describe("DataFn list reads", () => {
  it("keeps database order without sending rounded timestamp cursors", async () => {
    const firstPage = Array.from({ length: 100 }, (_, index) => index + 1);
    const boundary = { updatedAt: "2026-01-01T00:00:00.123Z", id: "test-context-100" };
    const read = vi
      .fn()
      .mockResolvedValueOnce({ data: firstPage, nextCursor: boundary })
      .mockResolvedValueOnce({ data: [101, 102], nextCursor: null });

    await expect(readDatafnPages<number>(read)).resolves.toEqual([
      ...firstPage,
      101,
      102,
    ]);
    expect(read.mock.calls).toEqual([
      [{ limit: 100, offset: 0 }],
      [{ limit: 100, offset: 100 }],
    ]);
  });

  it("fails if the server reports continuation after a partial page", async () => {
    const read = vi
      .fn()
      .mockResolvedValue({ data: [1], nextCursor: { id: "test-revision-1" } });

    await expect(readDatafnPages<number>(read)).rejects.toThrow("incomplete page");
    expect(read).toHaveBeenCalledTimes(1);
  });
});
