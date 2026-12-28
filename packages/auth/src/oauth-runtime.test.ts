import type { DatabaseClient } from "@skillplane/db";
import { createHmac } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { beginConsent } from "./oauth-consent.js";
import {
  createOAuthRuntime,
  OAUTH_SCOPE_DESCRIPTIONS,
  OAUTH_SCOPES,
} from "./oauth-runtime.js";

const issuer = "https://app.example.test";
const resource = "https://mcp.example.test/mcp";
const tokenPepper = "test-consent-request-pepper-long-enough";

describe("OAuth runtime", () => {
  it("describes every supported permission with action-specific copy", () => {
    expect(Object.keys(OAUTH_SCOPE_DESCRIPTIONS)).toEqual([...OAUTH_SCOPES]);
    expect(OAUTH_SCOPE_DESCRIPTIONS["skills:write"]).toContain("Create skills");
    expect(OAUTH_SCOPE_DESCRIPTIONS["skills:write"]).toContain("skill records");
    expect(OAUTH_SCOPE_DESCRIPTIONS["skills:read"]).toContain("unpublished proposals");
    expect(OAUTH_SCOPE_DESCRIPTIONS["skills:publish"]).toContain("Approve");
    expect(OAUTH_SCOPE_DESCRIPTIONS["skills:publish"]).toContain("publish");
    expect(OAUTH_SCOPE_DESCRIPTIONS["skills:publish"]).toContain("amendment policies");
    expect(OAUTH_SCOPE_DESCRIPTIONS["contexts:write"]).toContain(
      "archive or restore contexts",
    );
    expect(OAUTH_SCOPE_DESCRIPTIONS["contexts:write"]).toContain("context details");
  });

  it("keeps the global receiver when the provider calls the configured fetch", async () => {
    const fetcher: typeof fetch = function (this: unknown) {
      expect(this).toBe(globalThis);
      return Promise.resolve(new Response(null, { status: 204 }));
    };
    const runtime = createOAuthRuntime({
      database: {} as DatabaseClient,
      config: { issuer, resource, tokenPepper, fetcher },
      emit: vi.fn(),
    });

    const response = await runtime.fetcher("https://client.example.test/metadata");

    expect(response.status).toBe(204);
  });

  it("stores only a keyed hash of the consent request handle", async () => {
    const query = vi.fn<(sql: string, values: unknown[]) => Promise<void>>();
    const runtime = createOAuthRuntime({
      database: { pool: { query } } as unknown as DatabaseClient,
      config: { issuer, resource, tokenPepper },
      emit: vi.fn(),
    });
    const authorization = new URL("/auth/oauth/authorize", issuer);
    authorization.searchParams.set(
      "redirect_uri",
      "https://client.example.test/callback",
    );

    const response = await beginConsent(
      runtime,
      new Request(authorization),
      "test-user",
    );
    const location = response.headers.get("location");
    if (!location) throw new Error("Consent redirect is missing");
    const handle = new URL(location).searchParams.get("request");
    if (!handle) throw new Error("Consent request handle is missing");

    expect(query).toHaveBeenCalledOnce();
    const values = query.mock.lastCall?.[1];
    expect(values?.[1]).toBe(
      createHmac("sha256", tokenPepper).update(handle).digest("hex"),
    );
    expect(JSON.stringify(values)).not.toContain(handle);
  });
});
