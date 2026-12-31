import { createHash } from "node:crypto";
import { createSqlAtomicKVStore } from "@superfunctions/db/adapters/sql-kv";
import { createRateLimiter } from "@superfunctions/middleware/rate-limit";
import type { Pool } from "pg";

export interface RateLimitDecision {
  readonly allowed: boolean;
  readonly remaining: number;
  readonly retryAfterSeconds: number;
}

function fixedWindow(key: string, windowSeconds: number, now: Date) {
  const epochSeconds = Math.floor(now.getTime() / 1000);
  const startedSeconds = Math.floor(epochSeconds / windowSeconds) * windowSeconds;
  return {
    bucketHash: createHash("sha256").update(key).digest("hex"),
    startedSeconds,
    retryAfterSeconds: Math.max(1, startedSeconds + windowSeconds - epochSeconds),
  };
}

export function createAtomicPostgresRateLimiter(
  pool: Pool,
  limit: number,
  windowSeconds: number,
) {
  if (
    !Number.isInteger(limit) ||
    limit < 1 ||
    !Number.isInteger(windowSeconds) ||
    windowSeconds < 1
  ) {
    throw new Error("Rate-limit configuration must use positive integers");
  }
  const atomicStore = createSqlAtomicKVStore({
    dialect: "postgres",
    query: async (sql, params) =>
      (await pool.query<{ value?: string | null; updated?: "0" | "1" }>(sql, params))
        .rows,
  });

  return async (key: string, now = new Date()): Promise<RateLimitDecision> => {
    const { bucketHash, retryAfterSeconds } = fixedWindow(key, windowSeconds, now);
    // A request owns its clock: concurrent OTP calls may supply different times.
    // Epoch mode uses one atomic increment, including across Worker isolates.
    const limiter = createRateLimiter({
      algorithm: "fixed-window",
      fixedWindowAlignment: "epoch",
      maxRequests: limit,
      windowMs: windowSeconds * 1000,
      now: () => now.getTime(),
      atomicStore,
    });
    const { allowed, remaining } = await limiter.check({ key: bucketHash });
    return { allowed, remaining, retryAfterSeconds };
  };
}
