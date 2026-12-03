import { expect, it, vi } from "vitest";
import { fetchPostHog } from "./posthog-fetch.js";

const retryDate = new Date("2030-12-03T00:00:00.000Z").toUTCString();
const asctime = "Sun Nov  6 08:49:37 1994";
it.each([
  ["00030", "30"],
  ["9007199254740992", "9007199254740991"],
  [retryDate, retryDate],
  ["Sunday, 06-Nov-94 08:49:37 GMT", "Sun, 06 Nov 1994 08:49:37 GMT"],
  [asctime, "Sun, 06 Nov 1994 08:49:37 GMT"],
  ["01/01/2030", null],
  ["test-only reflected value", null],
  ["Invalid Date", null],
] as const)(
  "preserves only valid retry metadata from a rejected response",
  async (input, expected) => {
    vi.stubGlobal(
      "fetch",
      async () =>
        new Response("test-only reflected body", {
          status: 503,
          headers: {
            "retry-after": input,
            "x-reflected": "test-only reflected header",
          },
        }),
    );
    try {
      const response = await fetchPostHog("https://analytics.example.test", {
        method: "POST",
      });
      expect(response.status).toBe(503);
      expect(response.headers.get("retry-after")).toBe(expected);
      expect(response.headers.has("x-reflected")).toBe(false);
      await expect(response.text()).resolves.toBe("");
    } finally {
      vi.unstubAllGlobals();
    }
  },
);
