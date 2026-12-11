import { describe, expect, it, vi } from "vitest";
import { createApiApp, createRoutedApiApplication, MIDDLEWARE_ORDER } from "./index.js";

const fixedNow = () => new Date("2026-07-26T00:00:00.000Z");
const fixedRequestId = () => "req_phase_01";

const readyResult = {
  ok: true,
  checks: {
    configuration: { ok: true, code: "CONFIG_VALID", latencyMs: 1 },
    postgres: { ok: true, code: "POSTGRES_READY", latencyMs: 2 },
    objectStorage: { ok: true, code: "R2_READY", latencyMs: 3 },
  },
} as const;

describe("createApiApp", () => {
  it.each([
    {
      scenario: "on a gateway with release metadata",
      path: "/api/v1/version",
      bindings: {
        SKILLPLANE_RELEASE_TAG: "skillplane-cloudflare-v0.0.0-test",
        SKILLPLANE_SOURCE_COMMIT: "a".repeat(40),
        SKILLPLANE_BUILT_AT: "2026-07-26T00:00:00.000Z",
        RUNTIME_ENV: "production",
        SKILLPLANE_ROLE: "gateway",
      },
      version: {
        tag: "skillplane-cloudflare-v0.0.0-test",
        commit: "a".repeat(40),
        builtAt: "2026-07-26T00:00:00.000Z",
      },
    },
    {
      scenario: "at the app alias on a cell without metadata",
      path: "/version",
      bindings: { SKILLPLANE_ROLE: "cell", RUNTIME_ENV: "production" },
      version: { tag: null, commit: null, builtAt: null },
    },
    {
      scenario: "locally without metadata",
      path: "/api/v1/version",
      bindings: {},
      version: { tag: null, commit: null, builtAt: null },
    },
  ])(
    "serves the public version $scenario before runtime and service setup",
    async ({ path, bindings, version }) => {
      const services = vi.fn(() => {
        throw new Error("Version must not initialize services");
      });
      const local = createApiApp({ getServices: services });
      const fetchLocal = vi.fn(local.fetch.bind(local));
      const app = createRoutedApiApplication({
        local: { fetch: fetchLocal },
        services,
      });
      const url = `http://localhost${path}`;
      const routedWorkspace = "x-skillplane-routed-workspace-id";
      const headers = {
        [routedWorkspace]: "workspace:untrusted",
        "x-request-id": "test-version-request",
      };
      const response = await app.fetch(new Request(url, { headers }), bindings);

      expect(response.status).toBe(200);
      expect(response.headers.get("cache-control")).toBe("no-store");
      expect(response.headers.get("x-request-id")).toBe(headers["x-request-id"]);
      expect(await response.json()).toEqual({
        ...version,
        repository: "https://github.com/21nCo/skillplane",
      });
      expect(fetchLocal.mock.calls[0]?.[0].headers.get(routedWorkspace)).toBeNull();

      const head = await app.fetch(
        new Request(url, { method: "HEAD", headers }),
        bindings,
      );
      expect(head.status).toBe(200);
      expect(head.headers.get("cache-control")).toBe("no-store");
      expect(head.headers.get("x-request-id")).toBe(headers["x-request-id"]);
      expect(await head.text()).toBe("");
      expect(services).not.toHaveBeenCalled();
    },
  );

  it("serves liveness without calling dependency readiness", async () => {
    let readinessCalled = false;
    const app = createApiApp({
      now: fixedNow,
      requestId: fixedRequestId,
      readiness: async () => {
        readinessCalled = true;
        throw new Error("should not be called");
      },
    });

    const response = await app.request("/api/v1/health/live");

    expect(response.status).toBe(200);
    expect(readinessCalled).toBe(false);
    expect(await response.json()).toEqual({
      ok: true,
      data: {
        service: "skillplane-app",
        status: "live",
        checkedAt: "2026-07-26T00:00:00.000Z",
      },
      meta: {
        requestId: "req_phase_01",
      },
    });
  });

  it("reports ready only after all real dependency probes pass", async () => {
    const app = createApiApp({
      now: fixedNow,
      requestId: fixedRequestId,
      readiness: async () => readyResult,
    });

    const response = await app.request("/api/v1/health/ready");
    const body = await response.json();

    expect(response.status).toBe(200);
    expect(body).toMatchObject({
      ok: true,
      data: {
        status: "ready",
        checks: readyResult.checks,
      },
    });
  });

  it("returns a redacted not-ready response when a dependency fails", async () => {
    const app = createApiApp({
      now: fixedNow,
      requestId: fixedRequestId,
      readiness: async () => ({
        ok: false,
        checks: {
          configuration: { ok: true, code: "CONFIG_VALID", latencyMs: 1 },
          postgres: {
            ok: false,
            code: "POSTGRES_UNAVAILABLE",
            latencyMs: 2,
          },
          objectStorage: { ok: true, code: "R2_READY", latencyMs: 3 },
        },
      }),
    });

    const response = await app.request("/api/v1/health/ready");
    const serialized = JSON.stringify(await response.json());

    expect(response.status).toBe(503);
    expect(serialized).toContain("POSTGRES_UNAVAILABLE");
    expect(serialized).not.toContain("postgresql://");
    expect(serialized).not.toContain("password");
  });

  it("applies middleware in the declared order with security headers", async () => {
    const observed: string[] = [];
    const app = createApiApp({
      now: fixedNow,
      requestId: fixedRequestId,
      readiness: async () => readyResult,
      middlewareObserver: (name) => observed.push(name),
    });

    const response = await app.request("/api/v1/health/live");

    expect(observed).toEqual(MIDDLEWARE_ORDER);
    expect(response.headers.get("x-request-id")).toBe("req_phase_01");
    expect(response.headers.get("x-content-type-options")).toBe("nosniff");
    expect(response.headers.get("x-frame-options")).toBe("DENY");
    expect(response.headers.get("cache-control")).toBe("private, no-store");
    expect(response.headers.get("server-timing")).toMatch(/^app;dur=/);
  });

  it("returns a stable request-scoped error envelope for unknown routes", async () => {
    const app = createApiApp({
      requestId: fixedRequestId,
      readiness: async () => readyResult,
    });

    const response = await app.request("/api/v1/unknown");

    expect(response.status).toBe(404);
    expect(await response.json()).toEqual({
      ok: false,
      error: {
        code: "ROUTE_NOT_FOUND",
        message: "The requested API route does not exist",
        requestId: "req_phase_01",
      },
    });
  });
});
