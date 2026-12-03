import { afterEach, describe, expect, it, vi } from "vitest";

const publicEnv = vi.hoisted(() => ({
  PUBLIC_DATAFN_DIRECT_ENABLED: "true",
  PUBLIC_DATAFN_TRANSPORT_CONSOLE: "false",
}));
const capturePostHog = vi.hoisted(() => vi.fn());

vi.mock("$env/dynamic/public", () => ({
  env: publicEnv,
}));
vi.mock("$lib/analytics/posthog.client.js", () => ({ capturePostHog }));

import {
  resetWorkspaceDatafnClients,
  withWorkspaceDatafnReadClient,
} from "../../src/lib/datafn/client.js";
import { listSkills } from "../../src/lib/skills/api.js";

const appOrigin = "https://skillplane-app.21n.dev";
const workspaceId = "workspace:one";

afterEach(async () => {
  await resetWorkspaceDatafnClients();
  publicEnv.PUBLIC_DATAFN_DIRECT_ENABLED = "true";
  capturePostHog.mockReset();
  vi.unstubAllGlobals();
});

describe("first-party regional DataFn read boundary", () => {
  it("lets an in-flight regional operation finish after a sibling falls back", async () => {
    vi.stubGlobal("window", { location: { origin: appOrigin } });
    vi.stubGlobal("document", { cookie: "skillplane.csrf=csrf-token" });
    const firstRead = Promise.withResolvers<undefined>();
    const continueReading = Promise.withResolvers<undefined>();
    let regionalReads = 0;
    let canonicalReads = 0;
    vi.stubGlobal(
      "fetch",
      vi.fn<typeof fetch>(async (input) => {
        const url = new URL(String(input), appOrigin);
        if (url.pathname === "/api/v1/datafn/route") {
          const now = Date.now();
          return Response.json({
            version: 1,
            httpUrl: "https://skillplane-datafn-in-south.21n.dev/datafn",
            ticket: "test-route-ticket",
            expiresAt: now + 60_000,
            renewAfter: now + 45_000,
          });
        }
        if (url.origin === appOrigin) canonicalReads++;
        else if (++regionalReads === 2) return new Response(null, { status: 502 });
        return Response.json({ ok: true, result: { data: [], nextCursor: null } });
      }),
    );

    const notes = withWorkspaceDatafnReadClient(workspaceId, async (client) => {
      await client.contextNoteInventories.query({ limit: 1 });
      firstRead.resolve(undefined);
      await continueReading.promise;
      return client.skillContexts.query({ limit: 1 });
    });
    try {
      await Promise.race([firstRead.promise, notes]);
      await withWorkspaceDatafnReadClient(workspaceId, (client) =>
        client.contextKnowledgeRevisions.query({ limit: 1 }),
      );
    } finally {
      continueReading.resolve(undefined);
      await notes;
    }
    expect(canonicalReads).toBe(1);
    expect(regionalReads).toBe(3);
  });

  it("bootstraps once, omits cookies regionally, and renews after a placement mismatch", async () => {
    vi.stubGlobal("window", { location: { origin: appOrigin } });
    vi.stubGlobal("document", { cookie: "skillplane.csrf=csrf-token" });
    let bootstrapCount = 0;
    let oldRegionReads = 0;
    const requests: {
      url: string;
      credentials: RequestCredentials | undefined;
      headers: Headers;
    }[] = [];
    const fetchMock = vi.fn<typeof fetch>(async (input, init) => {
      const url = new URL(String(input), appOrigin);
      const headers = new Headers(init?.headers);
      requests.push({ url: url.href, credentials: init?.credentials, headers });
      if (url.pathname === "/api/v1/datafn/route") {
        bootstrapCount++;
        const now = Date.now();
        return Response.json({
          version: 1,
          httpUrl:
            bootstrapCount === 1
              ? "https://skillplane-datafn-in-south.21n.dev/datafn"
              : "https://skillplane-datafn-us-east.21n.dev/datafn",
          ticket: `ticket.${bootstrapCount}.signature`,
          expiresAt: now + 60_000,
          renewAfter: now + 45_000,
        });
      }
      if (url.hostname === "skillplane-datafn-in-south.21n.dev") {
        oldRegionReads++;
        if (oldRegionReads === 3) {
          return Response.json(
            {
              ok: false,
              error: {
                code: "DATAFN_REGION_MISMATCH",
                message: "Workspace moved",
                details: { executionStarted: false },
              },
            },
            { status: 409 },
          );
        }
      }
      return Response.json({ ok: true, result: { data: [], nextCursor: null } });
    });
    vi.stubGlobal("fetch", fetchMock);

    await Promise.all([listSkills({ workspaceId }), listSkills({ workspaceId })]);
    expect(bootstrapCount).toBe(1);
    expect(oldRegionReads).toBe(2);
    expect(
      requests.filter((request) => request.url.includes("datafn-in-south")),
    ).toHaveLength(2);
    expect(requests[0]?.credentials).toBe("include");
    expect(requests[0]?.headers.get("x-authfn-csrf")).toBe("csrf-token");
    for (const request of requests.slice(1)) {
      expect(request.credentials).toBe("omit");
      expect(request.headers.get("cookie")).toBeNull();
      expect(request.headers.get("x-datafn-route-ticket")).toBe("ticket.1.signature");
    }

    await listSkills({ workspaceId });
    expect(bootstrapCount).toBe(2);
    expect(requests.at(-1)?.url).toContain(
      "skillplane-datafn-us-east.21n.dev/datafn/query",
    );
    expect(requests.at(-1)?.headers.get("x-datafn-route-ticket")).toBe(
      "ticket.2.signature",
    );
    expect(capturePostHog).toHaveBeenCalledWith(
      "datafn.transport",
      expect.objectContaining({ phase: "bootstrap", route: "gateway", status: 200 }),
    );
    expect(capturePostHog).toHaveBeenCalledWith(
      "datafn.transport",
      expect.objectContaining({ phase: "datafn", route: "regional", status: 200 }),
    );
    expect(capturePostHog).toHaveBeenCalledWith(
      "datafn.transport",
      expect.objectContaining({ phase: "total", route: "regional", status: 200 }),
    );
  });

  it("falls back to canonical reads when route bootstrap is unavailable", async () => {
    vi.stubGlobal("window", { location: { origin: appOrigin } });
    vi.stubGlobal("document", { cookie: "skillplane.csrf=csrf-token" });
    const requests: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn<typeof fetch>(async (input) => {
        const url = new URL(String(input), appOrigin);
        requests.push(url.pathname);
        if (url.pathname === "/api/v1/datafn/route") {
          return new Response(null, { status: 404 });
        }
        return Response.json({ ok: true, result: { data: [], nextCursor: null } });
      }),
    );
    await listSkills({ workspaceId });
    await listSkills({ workspaceId });
    expect(requests).toEqual([
      "/api/v1/datafn/route",
      "/datafn/query",
      "/datafn/query",
    ]);
  });

  it("falls back canonically when a workspace is outside the direct-routing canary", async () => {
    vi.stubGlobal("window", { location: { origin: appOrigin } });
    vi.stubGlobal("document", { cookie: "skillplane.csrf=csrf-token" });
    const requests: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn<typeof fetch>(async (input) => {
        const url = new URL(String(input), appOrigin);
        requests.push(url.pathname);
        if (url.pathname === "/api/v1/datafn/route") {
          return Response.json(
            {
              ok: false,
              error: {
                code: "DATAFN_ROUTE_FORBIDDEN",
                message: "Regional routing is unavailable for this workspace",
              },
            },
            { status: 403 },
          );
        }
        return Response.json({ ok: true, result: { data: [], nextCursor: null } });
      }),
    );

    await listSkills({ workspaceId });

    expect(requests).toEqual(["/api/v1/datafn/route", "/datafn/query"]);
  });

  it("uses only the canonical transport when the rollout flag is withdrawn", async () => {
    publicEnv.PUBLIC_DATAFN_DIRECT_ENABLED = "false";
    vi.stubGlobal("window", { location: { origin: appOrigin } });
    const requests: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn<typeof fetch>(async (input) => {
        requests.push(new URL(String(input), appOrigin).pathname);
        return Response.json({ ok: true, result: { data: [], nextCursor: null } });
      }),
    );

    await listSkills({ workspaceId });

    expect(requests).toEqual(["/datafn/query"]);
    expect(capturePostHog).toHaveBeenCalledWith(
      "datafn.transport",
      expect.objectContaining({ phase: "total", route: "gateway", status: 200 }),
    );
  });

  it.each([
    ["network failure", new TypeError("Failed to fetch")],
    ["regional 502", new Response(null, { status: 502 })],
    ["regional 504", new Response(null, { status: 504 })],
  ])("falls back canonically after %s", async (_label, regionalFailure) => {
    vi.stubGlobal("window", { location: { origin: appOrigin } });
    vi.stubGlobal("document", { cookie: "skillplane.csrf=csrf-token" });
    const requests: { url: string; headers: Headers }[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn<typeof fetch>(async (input, init) => {
        const url = new URL(String(input), appOrigin);
        requests.push({ url: url.href, headers: new Headers(init?.headers) });
        if (url.pathname === "/api/v1/datafn/route") {
          const now = Date.now();
          return Response.json({
            version: 1,
            httpUrl: "https://skillplane-datafn-in-south.21n.dev/datafn",
            ticket: "ticket.1.signature",
            expiresAt: now + 60_000,
            renewAfter: now + 45_000,
          });
        }
        if (url.hostname === "skillplane-datafn-in-south.21n.dev") {
          if (regionalFailure instanceof Response) return regionalFailure.clone();
          throw regionalFailure;
        }
        return Response.json({ ok: true, result: { data: [], nextCursor: null } });
      }),
    );

    await listSkills({ workspaceId });

    const regionalRequestIndex = requests.findIndex(
      (request) =>
        new URL(request.url).hostname === "skillplane-datafn-in-south.21n.dev" &&
        request.headers.get("x-datafn-route-ticket") === "ticket.1.signature",
    );
    const canonicalRequestIndex = requests.findIndex(
      (request) => request.url === `${appOrigin}/datafn/query`,
    );
    expect(regionalRequestIndex).toBeGreaterThan(-1);
    expect(canonicalRequestIndex).toBeGreaterThan(regionalRequestIndex);
    expect(requests.at(-1)?.url).toBe(`${appOrigin}/datafn/query`);
  });

  it("does not bypass regional policy denials through the canonical transport", async () => {
    vi.stubGlobal("window", { location: { origin: appOrigin } });
    vi.stubGlobal("document", { cookie: "skillplane.csrf=csrf-token" });
    const requests: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn<typeof fetch>(async (input) => {
        const url = new URL(String(input), appOrigin);
        requests.push(url.href);
        if (url.pathname === "/api/v1/datafn/route") {
          const now = Date.now();
          return Response.json({
            version: 1,
            httpUrl: "https://skillplane-datafn-in-south.21n.dev/datafn",
            ticket: "ticket.1.signature",
            expiresAt: now + 60_000,
            renewAfter: now + 45_000,
          });
        }
        return Response.json(
          {
            ok: false,
            error: {
              code: "DATAFN_ROUTE_RATE_LIMITED",
              message: "Regional request limit exceeded",
            },
          },
          { status: 429 },
        );
      }),
    );

    await expect(listSkills({ workspaceId })).rejects.toMatchObject({
      code: "DATAFN_ROUTE_RATE_LIMITED",
    });
    expect(requests.filter((url) => url === `${appOrigin}/datafn/query`)).toHaveLength(
      0,
    );
  });
});
