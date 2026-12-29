import type { Pool } from "pg";
import { describe, expect, it, vi } from "vitest";
import { createAtomicPostgresRateLimiter } from "./rate-limit.js";

describe("createAtomicPostgresRateLimiter", () => {
  it.each([1.5, NaN, Infinity, 0, -1])(
    "rejects a %s-second window before querying Postgres",
    (windowSeconds) => {
      const query = vi.fn();
      const pool = { query } as unknown as Pool;

      expect(() => createAtomicPostgresRateLimiter(pool, 2, windowSeconds)).toThrow(
        "Rate-limit configuration must use positive integers",
      );
      expect(query).not.toHaveBeenCalled();
    },
  );

  it("counts requests and resets the quota at the next window boundary", async () => {
    const counts = new Map<string, number>();
    const query = vi.fn(async (_sql: string, [key, increment]: [string, number]) => {
      const count = (counts.get(key) ?? 0) + increment;
      counts.set(key, count);
      return { rows: [{ value: String(count) }] };
    });
    const limiter = createAtomicPostgresRateLimiter(
      { query } as unknown as Pool,
      2,
      60,
    );

    await expect(limiter("test-client", new Date(65_000))).resolves.toEqual({
      allowed: true,
      remaining: 1,
      retryAfterSeconds: 55,
    });
    await expect(limiter("test-client", new Date(66_000))).resolves.toEqual({
      allowed: true,
      remaining: 0,
      retryAfterSeconds: 54,
    });
    await expect(limiter("test-client", new Date(119_000))).resolves.toEqual({
      allowed: false,
      remaining: 0,
      retryAfterSeconds: 1,
    });
    await expect(limiter("test-client", new Date(120_000))).resolves.toEqual({
      allowed: true,
      remaining: 1,
      retryAfterSeconds: 60,
    });
  });
});
