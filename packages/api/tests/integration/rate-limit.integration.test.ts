import { randomUUID } from "node:crypto";
import { migrateDatabase, resolveTestDatabaseUrl } from "@skillplane/db";
import { Hono } from "hono";
import { Pool } from "pg";
import { expect, it, vi } from "vitest";
import type { ApiEnvironment, ApiServices } from "../../src/context.js";
import { rateLimitMiddleware } from "../../src/middleware/rate-limit.js";

function createTestApp(pool: Pool, limit = 5) {
  const app = new Hono<ApiEnvironment>();
  app.use("*", async (context, next) => {
    context.set("services", {
      deploymentRole: "gateway",
      controlDatabase: { pool },
    } as ApiServices);
    context.set("requestId", "request:test");
    await next();
  });
  app.use("*", rateLimitMiddleware(limit));
  app.get("/test-rate-limit", (context) => context.json({ ok: true }));
  return app;
}

it("shares a fixed-window quota between middleware instances backed by separate pools", async () => {
  const connectionString = await resolveTestDatabaseUrl();
  await migrateDatabase(connectionString);
  const pools = [new Pool({ connectionString }), new Pool({ connectionString })];
  try {
    const apps = pools.map((pool) => createTestApp(pool));
    const first = apps[0];
    const second = apps[1];
    if (!first || !second) throw new Error("Two middleware instances are required");
    const options = { headers: { "cf-connecting-ip": `test-network-${randomUUID()}` } };
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-07-26T00:00:45.300Z"));
    const responses = await Promise.all(
      Array.from({ length: 20 }, (_, index) =>
        (index % 2 === 0 ? first : second).request("/test-rate-limit", options),
      ),
    );
    const allowed = responses.filter((response) => response.status === 200);
    const denied = responses.filter((response) => response.status === 429);
    expect(allowed).toHaveLength(5);
    expect(denied).toHaveLength(15);
    expect(
      allowed.map((response) => response.headers.get("x-ratelimit-remaining")).sort(),
    ).toMatchInlineSnapshot(`
      [
        "0",
        "1",
        "2",
        "3",
        "4",
      ]
    `);
    for (const response of allowed) {
      expect(response.headers.get("retry-after")).toBeNull();
    }
    for (const response of denied) {
      expect({
        remaining: response.headers.get("x-ratelimit-remaining"),
        retryAfter: response.headers.get("retry-after"),
      }).toMatchInlineSnapshot(`
        {
          "remaining": "0",
          "retryAfter": "15",
        }
      `);
    }

    vi.setSystemTime(new Date("2026-07-26T00:01:00Z"));
    const reset = await first.request("/test-rate-limit", options);
    expect(reset.status).toBe(200);
    expect(reset.headers.get("x-ratelimit-remaining")).toBe("4");
  } finally {
    vi.useRealTimers();
    await Promise.all(pools.map((pool) => pool.end()));
  }
});

it("does not exhaust contention retries across request-scoped middleware stores", async () => {
  const connectionString = await resolveTestDatabaseUrl();
  await migrateDatabase(connectionString);
  const pool = new Pool({ connectionString, max: 20 });
  try {
    const apps = Array.from({ length: 20 }, () => createTestApp(pool, 240));
    const options = { headers: { "cf-connecting-ip": `test-network-${randomUUID()}` } };
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-07-26T00:00:45.300Z"));
    const responses = await Promise.all(
      apps.map((app) => app.request("/test-rate-limit", options)),
    );
    expect(responses.map((response) => response.status)).toEqual(Array(20).fill(200));
    expect(
      responses
        .map((response) => Number(response.headers.get("x-ratelimit-remaining")))
        .sort((left, right) => left - right),
    ).toEqual(Array.from({ length: 20 }, (_, index) => 220 + index));
  } finally {
    vi.useRealTimers();
    await pool.end();
  }
});

it("keeps a separate count for each address", async () => {
  const connectionString = await resolveTestDatabaseUrl();
  await migrateDatabase(connectionString);
  const pool = new Pool({ connectionString });
  try {
    const app = createTestApp(pool);
    const run = randomUUID();
    const visit = async (address: string) =>
      (
        await app.request("/test-rate-limit", {
          headers: { "cf-connecting-ip": `${address}-${run}` },
        })
      ).status;
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-07-26T00:00:45.300Z"));

    const different = await Promise.all(
      Array.from({ length: 20 }, (_, index) => visit(`192.0.2.${String(index + 1)}`)),
    );
    expect(different).toEqual(Array(20).fill(200));

    const same = await Promise.all(
      Array.from({ length: 20 }, () => visit("198.51.100.1")),
    );
    expect(same.filter((status) => status === 200)).toHaveLength(5);
    expect(same.filter((status) => status === 429)).toHaveLength(15);
    expect(await visit("198.51.100.2")).toBe(200);
  } finally {
    vi.useRealTimers();
    await pool.end();
  }
});
