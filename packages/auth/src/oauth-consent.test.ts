import type { AuthFnRuntimeConfig } from "authfn";
import type { Pool } from "pg";
import { describe, expect, it, vi } from "vitest";
import { createOAuthConsentPlugin } from "./oauth-consent.js";
import type { OAuthRuntime } from "./oauth-runtime.js";

vi.mock("authfn/core/sessions", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  requireCookieSession: async () => ({ user: { id: "test-user" } }),
}));

describe("OAuth consent identity label", () => {
  it.each([
    [null, "Signed-in Skillplane account"],
    ["invalid", "Signed-in Skillplane account"],
    ["alice@example.test", "al•••@example.test"],
    ["a@example.test", "a•••@example.test"],
  ])("shows the safe identity label for %j", async (email, label) => {
    const issuer = "https://app.skillplane.dev";
    const query = vi.fn(async (sql: string) => {
      if (sql.includes("UPDATE oauth_consent_requests")) {
        return {
          rows: [
            {
              id: "test-consent",
              params: {
                client_id: "test-client",
                redirect_uri: "https://agent.example.test/callback",
                resource: "https://mcp.skillplane.dev/mcp",
                scope: "skills:read",
              },
            },
          ],
        };
      }
      if (sql.includes("FROM authfn_users")) {
        return { rows: [{ primary_email: email }] };
      }
      return { rows: [] };
    });
    const runtime: OAuthRuntime = {
      pool: { query } as unknown as Pool,
      store: {} as OAuthRuntime["store"],
      issuer,
      resource: "https://mcp.skillplane.dev/mcp",
      tokenPepper: "test-oauth-pepper",
      fetcher: vi.fn<typeof fetch>(),
      allowDocumentLocalhostRedirects: true,
      now: () => new Date(0),
      emit: vi.fn(),
    };
    const plugin = createOAuthConsentPlugin(runtime, vi.fn());
    const route = plugin
      .routes?.({
        config: {} as AuthFnRuntimeConfig,
        namespace: "authfn",
        basePath: "/auth",
        hooks: {},
      })
      .find((route) => route.method === "GET" && route.path === "/oauth/consent");
    if (!route) throw new Error("OAuth consent details route is missing");

    const response = await route.handler(
      new Request(new URL("/auth/oauth/consent?request=test-request", issuer)),
      undefined as never,
    );

    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ identity: { label } });
  });
});
