import { describe, expect, it, vi } from "vitest";
import { readRevisionPages } from "../../src/lib/datafn/page.js";

describe("DataFn list reads", () => {
  it("uses the last revision as the next bounded filter", async () => {
    const firstPage = Array.from({ length: 100 }, (_, index) => ({
      revision: 102 - index,
    }));
    const lastPage = [{ revision: 2 }, { revision: 1 }];
    const read = vi
      .fn()
      .mockResolvedValueOnce({ data: firstPage, nextCursor: { revision: 3 } })
      .mockResolvedValueOnce({ data: lastPage, nextCursor: null });

    await expect(readRevisionPages(read)).resolves.toEqual([...firstPage, ...lastPage]);
    expect(read.mock.calls).toEqual([
      [{ limit: 100, filters: {} }],
      [{ limit: 100, filters: { revision: { lt: 3 } } }],
    ]);
  });

  it("fails if the server repeats a boundary", async () => {
    const read = vi
      .fn()
      .mockResolvedValue({ data: [{ revision: 1 }], nextCursor: { revision: 1 } });

    await expect(readRevisionPages(read)).rejects.toThrow("invalid revision boundary");
    expect(read).toHaveBeenCalledTimes(2);
  });
});
