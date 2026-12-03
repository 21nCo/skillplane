import { gunzipSync } from "node:zlib";
import { Hono } from "hono";
import { PostHog } from "posthog-node";
import { describe, expect, it, vi } from "vitest";
import type { ApiEnvironment } from "./context.js";
import { recordWorkspaceCreated, type WorkspacePostHogFactory } from "./product-analytics.js";

function analyticsApp(createPostHog?: WorkspacePostHogFactory) {
  const app = new Hono<ApiEnvironment>();
  app.get("/", (context) => {
    recordWorkspaceCreated(context, "user:test", "workspace:test", "personal", createPostHog);
    return context.text("ok");
  });
  return app;
}

describe("workspace product analytics delivery", () => {
  it("leaves capture disabled without both server bindings", async () => {
    const waitUntil = vi.fn();
    const worker = { waitUntil, passThroughOnException: vi.fn(), props: {} };
    const app = analyticsApp();

    const responses = await Promise.all([
      app.request(
        "/",
        undefined,
        { POSTHOG_PROJECT_TOKEN: "test-posthog-token" },
        worker,
      ),
      app.request(
        "/",
        undefined,
        { POSTHOG_HOST: "https://analytics.example.test" },
        worker,
      ),
    ]);

    expect(responses.map((response) => response.status)).toEqual([200, 200]);
    expect(waitUntil).not.toHaveBeenCalled();
  });

  it("schedules the flush with waitUntil and swallows a delivery failure", async () => {
    let rejectFlush: (error: Error) => void = () => undefined;
    const pendingFlush = new Promise<void>((_, reject) => {
      rejectFlush = reject;
    });
    const client = { capture: vi.fn(), shutdown: vi.fn(() => pendingFlush) };
    const waitUntil = vi.fn<(delivery: Promise<unknown>) => void>();
    const worker = { waitUntil, passThroughOnException: vi.fn(), props: {} };
    const log = vi.spyOn(console, "error").mockImplementation(() => undefined);
    try {
      const response = await analyticsApp(() => client).request("/", undefined, {}, worker);
      expect(response.status).toBe(200);
      expect(waitUntil).toHaveBeenCalledOnce();
      const delivery = waitUntil.mock.calls[0]?.[0];
      expect(delivery).toBeInstanceOf(Promise);
      rejectFlush(new Error("test analytics delivery failure"));
      await expect(delivery).resolves.toBeUndefined();
      expect(log).toHaveBeenCalledWith(
        JSON.stringify({ component: "api", event: "api.posthog.delivery.failed" }),
      );
    } finally {
      log.mockRestore();
    }
  });

  it("returns while the flush is pending without a Worker context", async () => {
    const pending = new Promise<void>(() => undefined);
    const client = { capture: vi.fn(), shutdown: vi.fn(() => pending) };

    const response = await analyticsApp(() => client).request("/");

    expect(response.status).toBe(200);
    expect(client.shutdown).toHaveBeenCalledOnce();
  });

  it("drains both queued events through the pinned SDK", async () => {
    const batches: unknown[] = [];
    const client = new PostHog("test-posthog-token", {
      host: "https://analytics.example.test",
      flushInterval: 0,
      fetch: async (_url, request) => {
        const bytes = Buffer.from(await new Response(request.body).arrayBuffer());
        const json =
          new Headers(request.headers).get("content-encoding") === "gzip"
            ? gunzipSync(bytes).toString("utf8")
            : bytes.toString("utf8");
        batches.push(JSON.parse(json));
        return new Response("{}");
      },
    });
    const waitUntil = vi.fn<(delivery: Promise<unknown>) => void>();
    const worker = { waitUntil, passThroughOnException: vi.fn(), props: {} };
    expect(
      (await analyticsApp(() => client).request("/", undefined, {}, worker)).status,
    ).toBe(200);
    await waitUntil.mock.calls[0]?.[0];

    const identity = {
      distinct_id: "user:test",
      properties: {
        $groups: { workspace: "workspace:test" },
        workspaceId: "workspace:test",
      },
    };
    expect(batches).toMatchObject([
      {
        batch: [
          { ...identity, event: "account_created" },
          { ...identity, event: "workspace_created" },
        ],
      },
    ]);
  });

  it("keeps rejected ingestion payloads out of logs", async () => {
    const reflectedData = "test-only reflected workspace and user data";
    const fetch = vi.fn(
      async () =>
        new Response(reflectedData, {
          // A terminal rejection exercises the SDK error log without retry delays.
          status: 413,
          headers: { "x-reflected": reflectedData },
        }),
    );
    vi.stubGlobal("fetch", fetch);
    const log = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const waitUntil = vi.fn<(delivery: Promise<unknown>) => void>();
    const worker = { waitUntil, passThroughOnException: vi.fn(), props: {} };
    try {
      const response = await analyticsApp().request(
        "/",
        undefined,
        {
          POSTHOG_PROJECT_TOKEN: "test-posthog-token",
          POSTHOG_HOST: "https://analytics.example.test",
        },
        worker,
      );
      expect(response.status).toBe(200);
      await waitUntil.mock.calls[0]?.[0];
      expect(fetch).toHaveBeenCalled();
      expect(log).toHaveBeenCalled();
      expect(JSON.stringify(log.mock.calls)).not.toContain(reflectedData);
    } finally {
      log.mockRestore();
      vi.unstubAllGlobals();
    }
  });
});
