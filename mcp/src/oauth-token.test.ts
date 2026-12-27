import type { ApiServices } from "@skillplane/api";
import { describe, expect, it } from "vitest";
import {
  GENERIC_CLIENT_ID,
  harness,
  mcpRequest,
} from "../tests/support/client-profile-contract.js";
import { authenticateMcpBearerCredential } from "./auth.js";

const ping = { jsonrpc: "2.0", id: 1, method: "ping" };

/** The stored records a token check reads; replaces one of them for a test. */
function withRecord(
  services: ApiServices,
  model: string,
  read: (record: object) => object | null,
): void {
  const { database } = services.auth.oauth.store as unknown as {
    readonly database: {
      findOne: (query: { readonly model: string }) => Promise<object | null>;
    };
  };
  const { findOne } = database;
  database.findOne = async (query) => {
    const record = await findOne(query);
    return query.model === model && record ? read(record) : record;
  };
}

describe("OAuth access tokens at the MCP endpoint", () => {
  it("takes the user, client, scopes and expiry from the verified token", async () => {
    const { services, token } = harness({ kind: "oauth", clientId: GENERIC_CLIENT_ID });
    await expect(
      authenticateMcpBearerCredential(token, mcpRequest(token, ping), services),
    ).resolves.toEqual({
      kind: "oauth",
      actorType: "user",
      actorId: "user:test",
      userId: "user:test",
      credentialId: "oauth-token:test",
      credentialKind: "oauth_access_token",
      clientId: GENERIC_CLIENT_ID,
      scopes: ["skills:read", "contexts:read"],
      expiresAt: new Date("2099-01-01T00:00:00.000Z"),
    });
  });

  it.each([
    ["an expired token", "oauth_provider_tokens", { expiresAt: new Date(0) }],
    ["a revoked token", "oauth_provider_tokens", { revokedAt: new Date(0) }],
    [
      "a token for another resource",
      "oauth_provider_tokens",
      { resource: "https://other.example.test/mcp" },
    ],
    ["a token of a revoked grant", "oauth_provider_grants", { revokedAt: new Date(0) }],
    ["a refresh token", "oauth_provider_tokens", { kind: "refresh" }],
  ])("answers %s with 401 and a sign-in challenge", async (_name, model, change) => {
    const { app, services, token } = harness({
      kind: "oauth",
      clientId: GENERIC_CLIENT_ID,
    });
    withRecord(services, model, (record) => ({ ...record, ...change }));
    const response = await app.fetch(mcpRequest(token, ping));
    expect(response.status).toBe(401);
    const challenge = response.headers.get("www-authenticate");
    expect(challenge).toContain('error="invalid_token"');
    expect(challenge).toContain(
      'resource_metadata="https://mcp.skillplane.dev/.well-known/oauth-protected-resource/mcp"',
    );
  });

  it("answers 503, not a sign-in challenge, when a token cannot be checked", async () => {
    const { app, services, token } = harness({
      kind: "oauth",
      clientId: GENERIC_CLIENT_ID,
    });
    withRecord(services, "oauth_provider_tokens", () => {
      throw new Error("database unavailable");
    });
    const requests = [
      mcpRequest(token, ping),
      new Request("https://mcp.skillplane.dev/downloads/test-grant", {
        headers: { authorization: `Bearer ${token}` },
      }),
    ];
    for (const request of requests) {
      const response = await app.fetch(request);
      expect(response.status).toBe(503);
      expect(response.headers.get("www-authenticate")).toBeNull();
    }
  });
});
