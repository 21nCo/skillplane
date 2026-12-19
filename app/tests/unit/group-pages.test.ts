import { describe, expect, it } from "vitest";
import { mergeGroupPages } from "$lib/groups/api.js";

describe("mergeGroupPages", () => {
  it("appends a new page in API order", () => {
    expect(
      mergeGroupPages([{ id: "a", name: "Alpha" }], [{ id: "b", name: "Beta" }]),
    ).toEqual([
      { id: "a", name: "Alpha" },
      { id: "b", name: "Beta" },
    ]);
  });

  it("moves a group renamed between pages to its newer position with its newer data", () => {
    expect(
      mergeGroupPages(
        [
          { id: "a", name: "Alpha" },
          { id: "b", name: "Beta" },
        ],
        [
          { id: "c", name: "Gamma" },
          { id: "a", name: "Zulu" },
        ],
      ),
    ).toEqual([
      { id: "b", name: "Beta" },
      { id: "c", name: "Gamma" },
      { id: "a", name: "Zulu" },
    ]);
  });
});
