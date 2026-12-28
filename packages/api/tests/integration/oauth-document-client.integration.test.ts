import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { purgeOAuthClients } from "@skillplane/testing";
import {
  OAUTH_ISSUER,
  OAUTH_RESOURCE,
  oauthForm,
  startOAuthTestEnvironment,
  verifyTestAccessToken,
  type OAuthTestEnvironment,
} from "../support/oauth-test-environment.test.support.js";

interface TokenPair {
  readonly access_token: string;
  readonly refresh_token: string;
}

const client = {
  clientId: "https://client.example.test/oauth/client-metadata.json",
  clientName: "Example Document Client",
  redirectUri: "https://client.example.test/oauth/callback",
};
const document = {
  client_id: client.clientId,
  client_name: client.clientName,
  client_uri: "https://client.example.test",
  redirect_uris: [client.redirectUri],
  // A published document also lists grants that other servers offer.
  grant_types: [
    "authorization_code",
    "refresh_token",
    "urn:ietf:params:oauth:grant-type:device_code",
  ],
  response_types: ["code"],
  token_endpoint_auth_method: "none",
};

describe("a client with a published metadata document", () => {
  let environment: OAuthTestEnvironment;
  let documentRequests = 0;

  beforeAll(async () => {
    const platformFetch = globalThis.fetch;
    const fetcher: typeof fetch = (input, init) => {
      const url = input instanceof Request ? input.url : String(input);
      if (url !== client.clientId) return platformFetch(input, init);
      documentRequests += 1;
      return Promise.resolve(Response.json(document));
    };
    // The services take the platform's fetch when they are built.
    vi.stubGlobal("fetch", fetcher);
    try {
      environment = await startOAuthTestEnvironment("document");
    } finally {
      vi.unstubAllGlobals();
    }
    await forgetClient();
  });

  afterAll(async () => {
    await forgetClient();
    await environment.close();
  });

  const forgetClient = () =>
    purgeOAuthClients(environment.services.database.pool, [client.clientId]);

  const token = (values: Readonly<Record<string, string>>) =>
    environment.app.fetch(
      new Request(
        `${OAUTH_ISSUER}/auth/oauth/token`,
        oauthForm({ client_id: client.clientId, resource: OAUTH_RESOURCE, ...values }),
      ),
    );

  it("signs in without registering, calls with its token and refreshes", async () => {
    const exchange = await environment.exchangeCode(
      await environment.authorize(client, "skills:read"),
    );
    expect(exchange.status, await exchange.clone().text()).toBe(200);
    const tokens = (await exchange.json()) as TokenPair;
    expect(documentRequests).toBe(1);
    await expect(
      verifyTestAccessToken(environment, tokens.access_token),
    ).resolves.toMatchObject({ clientId: client.clientId, scopes: ["skills:read"] });

    const refreshed = await token({
      grant_type: "refresh_token",
      refresh_token: tokens.refresh_token,
    });
    expect(refreshed.status, await refreshed.clone().text()).toBe(200);
    const rotated = (await refreshed.json()) as TokenPair;
    await expect(
      verifyTestAccessToken(environment, rotated.access_token),
    ).resolves.toMatchObject({ clientId: client.clientId });
  });

  it("cannot use a grant that only its document lists", async () => {
    const response = await token({
      grant_type: "urn:ietf:params:oauth:grant-type:device_code",
      device_code: "test-device-code",
    });
    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toMatchObject({
      error: "unsupported_grant_type",
    });
  });
});
