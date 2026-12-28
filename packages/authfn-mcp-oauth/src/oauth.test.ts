import type { Pool } from "pg";
import { describe, expect, it } from "vitest";
import { normalizeMcpClientRegistration } from "@mcpfn/auth";
import {
  base64Url,
  createOAuthSchema,
  keyedHash,
  normalizeOAuthConfig,
  readBearerToken,
  sha256Base64Url,
  signPayload,
  verifySignedPayload,
} from "./index.js";

const pool = {} as Pool;
const pepper = "unit-test-only-oauth-pepper-32-characters";

describe("OAuth 2.1 metadata and configuration", () => {
  it("keeps the global fetch receiver when the runtime calls fetcher as a property", async () => {
    const receiverSensitiveFetcher = function (this: unknown) {
      expect(this).toBe(globalThis);
      return Promise.resolve(new Response(null, { status: 204 }));
    } as typeof fetch;
    const runtime = normalizeOAuthConfig({
      pool,
      issuer: "https://app.skillplane.dev",
      tokenPepper: pepper,
      fetcher: receiverSensitiveFetcher,
    });

    const response = await runtime.fetcher("https://client.example.test/metadata");

    expect(response.status).toBe(204);
  });

  it("enforces maximum code, access, and refresh lifetimes", () => {
    expect(() =>
      normalizeOAuthConfig({
        pool,
        issuer: "https://app.skillplane.dev",
        tokenPepper: pepper,
        authorizationCodeTtlSeconds: 301,
      }),
    ).toThrow(/TTL/);
    expect(() =>
      normalizeOAuthConfig({
        pool,
        issuer: "https://app.skillplane.dev",
        tokenPepper: pepper,
        accessTokenTtlSeconds: 3_601,
      }),
    ).toThrow(/TTL/);
    expect(() =>
      normalizeOAuthConfig({
        pool,
        issuer: "https://app.skillplane.dev",
        tokenPepper: pepper,
        refreshTokenTtlSeconds: 30 * 24 * 60 * 60 + 1,
      }),
    ).toThrow(/TTL/);
  });

  it("exposes every OAuth table through the AuthFn plugin schema contract", () => {
    expect(createOAuthSchema().map((table) => table.modelName)).toEqual([
      "oauth_clients",
      "oauth_client_redirect_uris",
      "oauth_consents",
      "oauth_authorization_requests",
      "oauth_authorization_codes",
      "oauth_access_tokens",
      "oauth_refresh_tokens",
    ]);
  });
});

describe("OAuth client and redirect validation", () => {
  it("delegates exact HTTPS and loopback redirect normalization to McpFn", () => {
    const registration = normalizeMcpClientRegistration({
      clientId: "client",
      source: "dynamic",
      metadata: {
        redirect_uris: [
          "https://agent.example.test/callback?source=mcp",
          "http://127.0.0.1:49152/callback",
        ],
      },
    });
    expect(registration.redirectUris).toEqual([
      "http://127.0.0.1:49152/callback",
      "https://agent.example.test/callback?source=mcp",
    ]);
    expect(() =>
      normalizeMcpClientRegistration({
        clientId: "unsafe",
        source: "dynamic",
        metadata: { redirect_uris: ["http://agent.example.test/callback"] },
      }),
    ).toThrow(/unsafe|malformed/u);
  });
});

describe("opaque token primitives", () => {
  it("uses keyed hashes and tamper-evident request preservation", () => {
    const secret = `spo_${base64Url(new Uint8Array(32).fill(7))}`;
    const digest = keyedHash(secret, pepper);
    expect(digest).toMatch(/^[a-f0-9]{64}$/);
    expect(digest).not.toContain(secret);
    const signed = signPayload('{"request":"one"}', pepper);
    expect(verifySignedPayload(signed, pepper)).toBe('{"request":"one"}');
    expect(verifySignedPayload(`${signed}x`, pepper)).toBeNull();
  });

  it("produces the RFC 7636 S256 challenge vector", () => {
    expect(sha256Base64Url("dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk")).toBe(
      "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM",
    );
  });

  it("accepts bearer tokens only in the authorization header", () => {
    expect(
      readBearerToken(
        new Request("https://mcp.skillplane.dev/mcp", {
          headers: { authorization: "Bearer spo_example" },
        }),
      ),
    ).toBe("spo_example");
    expect(
      readBearerToken(
        new Request("https://mcp.skillplane.dev/mcp?access_token=spo_example"),
      ),
    ).toBeUndefined();
  });
});
