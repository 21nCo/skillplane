import { describe, expect, it, vi } from "vitest";
import { readDatafnPages } from "../../src/lib/datafn/page.js";

describe("DataFn list reads", () => {
  it("passes sort boundaries back unchanged and returns every ordered row", async () => {
    const firstPage = Array.from({ length: 100 }, (_, index) => index + 1);
    const boundary = { revision: 100, id: "test-revision-100" };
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
      [{ limit: 100 }],
      [{ limit: 100, cursor: { after: boundary } }],
    ]);
  });

  it("fails if the server repeats a boundary", async () => {
    const read = vi
      .fn()
      .mockResolvedValue({ data: [1], nextCursor: { id: "test-revision-1" } });

    await expect(readDatafnPages<number>(read)).rejects.toThrow("invalid page cursor");
    expect(read).toHaveBeenCalledTimes(2);
  });
});
