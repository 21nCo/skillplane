import { hashSecret } from "authfn/core/sessions";
import { createHash } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
  OAUTH_ISSUER,
  OAUTH_RESOURCE,
  startOAuthTestEnvironment,
  type OAuthTestEnvironment,
  type RegisteredTestClient,
} from "../support/oauth-test-environment.test.support.js";

describe("OAuth request and refresh safeguards", () => {
  let environment: OAuthTestEnvironment;
  let client: RegisteredTestClient;

  beforeAll(async () => {
    environment = await startOAuthTestEnvironment("retained-coverage");
    client = await environment.registerClient();
  });

  afterAll(async () => {
    await environment?.close();
  });

  async function issueRefreshToken(): Promise<string> {
    const response = await environment.exchangeCode(
      await environment.authorize(client),
    );
    expect(response.status).toBe(200);
    const tokens = (await response.json()) as { readonly refresh_token: string };
    return tokens.refresh_token;
  }

  function refresh(token: string, clientId = client.clientId): Promise<Response> {
    return environment.app.fetch(
      new Request(`${OAUTH_ISSUER}/auth/oauth/token`, {
        method: "POST",
        headers: {
          "content-type": "application/x-www-form-urlencoded",
          "cf-connecting-ip": environment.network,
        },
        body: new URLSearchParams({
          grant_type: "refresh_token",
          client_id: clientId,
          refresh_token: token,
          resource: OAUTH_RESOURCE,
        }),
      }),
    );
  }

  it("refuses a modified consent handle and still accepts the original", async () => {
    const authorization = new URL("/auth/oauth/authorize", OAUTH_ISSUER);
    authorization.search = new URLSearchParams({
      response_type: "code",
      client_id: client.clientId,
      redirect_uri: client.redirectUri,
      resource: OAUTH_RESOURCE,
      scope: "skills:read",
      code_challenge: createHash("sha256")
        .update("test-verifier".repeat(4))
        .digest("base64url"),
      code_challenge_method: "S256",
    }).toString();
    const headers = { cookie: environment.cookie };
    const started = await environment.app.fetch(
      new Request(authorization, {
        headers: { ...headers, "cf-connecting-ip": environment.network },
      }),
    );
    expect(started.status).toBe(302);
    const location = started.headers.get("location");
    if (!location) throw new Error("Consent redirect is missing");
    const handle = new URL(location).searchParams.get("request");
    if (!handle) throw new Error("Consent request handle is missing");

    const details = (request: string) => {
      const url = new URL("/auth/oauth/consent", OAUTH_ISSUER);
      url.searchParams.set("request", request);
      return environment.app.fetch(new Request(url, { headers }));
    };
    const refused = await details(`${handle}x`);
    expect(refused.status).toBe(400);
    await expect(refused.json()).resolves.toMatchObject({ error: "invalid_request" });
    expect((await details(handle)).status).toBe(200);
  });

  it("refuses a refresh from a different client without spending the token", async () => {
    const other = await environment.registerClient({ name: "Other Test Agent" });
    const token = await issueRefreshToken();

    const refused = await refresh(token, other.clientId);
    expect(refused.status).toBe(400);
    await expect(refused.json()).resolves.toMatchObject({ error: "invalid_grant" });
    expect((await refresh(token)).status).toBe(200);
  });

  it("refuses a refresh whose grant is absent without creating a replacement", async () => {
    const token = await issueRefreshToken();
    const { pool } = environment.services.database;
    const deleted = await pool.query<{ id: string }>(
      `DELETE FROM authfn_oauth_provider_grants
        WHERE id = (SELECT grant_id FROM authfn_oauth_provider_tokens WHERE token_hash = $1)
        RETURNING id`,
      [hashSecret(token)],
    );
    const grant = deleted.rows[0];
    if (!grant) throw new Error("The issued refresh token has no grant to remove");
    const readTokens = async () =>
      (
        await pool.query(
          "SELECT id, rotated_at FROM authfn_oauth_provider_tokens WHERE grant_id = $1 ORDER BY id",
          [grant.id],
        )
      ).rows;
    const original = await readTokens();
    expect(original).toHaveLength(2);

    const refused = await refresh(token);

    expect(refused.status).toBe(400);
    await expect(refused.json()).resolves.toMatchObject({ error: "invalid_grant" });
    expect(await readTokens()).toEqual(original);
  });

  it("preserves rotation and rejection when audit copying and reporting fail", async () => {
    const token = await issueRefreshToken();
    const runtime = environment.services.auth.oauth;
    const { adapter } = environment.services.database;
    const findMany = adapter.findMany.bind(adapter);
    const eventRead = vi
      .spyOn(adapter, "findMany")
      .mockImplementation(((query: Parameters<typeof findMany>[0]) =>
        query.model === "oauth_provider_events"
          ? Promise.reject(new Error("test event store unavailable"))
          : findMany(query)) as typeof findMany);
    const emit = vi
      .spyOn(runtime, "emit")
      .mockRejectedValue(new Error("test reporting failure"));

    try {
      const rotated = await refresh(token);
      expect(rotated.status).toBe(200);
      const replacement = (await rotated.json()) as { readonly refresh_token: string };
      expect(replacement.refresh_token).toMatch(/\S/u);
      expect(replacement.refresh_token).not.toBe(token);
      expect(emit).toHaveBeenCalledWith(
        expect.objectContaining({ type: "oauth.lifecycle.copy_failed" }),
      );

      emit.mockClear();
      const refused = await refresh("test-unknown-refresh-credential");
      expect(refused.status).toBe(400);
      await expect(refused.json()).resolves.toMatchObject({ error: "invalid_grant" });
      expect(emit).toHaveBeenCalledWith(
        expect.objectContaining({ type: "oauth.lifecycle.copy_failed" }),
      );
    } finally {
      emit.mockRestore();
      eventRead.mockRestore();
    }
  });
});
