import { Hono } from "hono";
import { describe, expect, it, vi } from "vitest";
import type { ApiEnvironment } from "./context.js";
import { recordWorkspaceCreated, type WorkspacePostHog } from "./product-analytics.js";

function analyticsApp(client?: WorkspacePostHog) {
  const app = new Hono<ApiEnvironment>();
  app.get("/", (context) => {
    recordWorkspaceCreated(context, "user:test", "workspace:test", "personal", client);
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
    const client = { capture: vi.fn(), flush: vi.fn(() => pendingFlush) };
    const waitUntil = vi.fn<(delivery: Promise<unknown>) => void>();
    const worker = { waitUntil, passThroughOnException: vi.fn(), props: {} };
    const log = vi.spyOn(console, "error").mockImplementation(() => undefined);
    try {
      const response = await analyticsApp(client).request("/", undefined, {}, worker);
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
    const client = { capture: vi.fn(), flush: vi.fn(() => pending) };

    const response = await analyticsApp(client).request("/");

    expect(response.status).toBe(200);
    expect(client.flush).toHaveBeenCalledOnce();
  });
});
