import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  createAuthTestEnvironment,
  type AuthTestEnvironment,
} from "../support/auth-test-environment.js";

/** The parts of each client's published metadata document that decide acceptance. */
const documents = {
  Linear: {
    client_id: "https://linear.app/.well-known/oauth-client-metadata/mcp.json",
    client_name: "Linear",
    client_uri: "https://linear.app",
    redirect_uris: ["https://linear.app/connect/mcp/callback"],
    grant_types: ["authorization_code", "refresh_token"],
    response_types: ["code"],
    token_endpoint_auth_method: "none",
  },
  Claude: {
    client_id: "https://claude.ai/oauth/mcp-oauth-client-metadata",
    client_name: "Claude",
    client_uri: "https://claude.ai",
    redirect_uris: ["https://claude.ai/api/mcp/auth_callback"],
    grant_types: [
      "authorization_code",
      "refresh_token",
      "urn:ietf:params:oauth:grant-type:jwt-bearer",
    ],
    response_types: ["code"],
    token_endpoint_auth_method: "none",
  },
  "Claude Code": {
    client_id: "https://claude.ai/oauth/claude-code-client-metadata",
    client_name: "Claude Code",
    client_uri: "https://claude.ai",
    redirect_uris: ["http://localhost/callback", "http://127.0.0.1/callback"],
    grant_types: ["authorization_code", "refresh_token"],
    response_types: ["code"],
    application_type: "native",
    token_endpoint_auth_method: "none",
  },
  "VS Code": {
    client_id: "https://vscode.dev/oauth/client-metadata.json",
    client_name: "Visual Studio Code",
    client_uri: "https://vscode.dev/product",
    redirect_uris: ["http://127.0.0.1:33418/", "https://vscode.dev/redirect"],
    grant_types: [
      "authorization_code",
      "refresh_token",
      "urn:ietf:params:oauth:grant-type:device_code",
    ],
    response_types: ["code"],
    application_type: "native",
    token_endpoint_auth_method: "none",
  },
  Codex: {
    client_id: "https://chatgpt.com/oauth/codex/codex-test-client/client.json",
    client_name: "Codex",
    client_uri: "https://chatgpt.com/codex",
    redirect_uris: [
      "http://127.0.0.1/callback/codex-test-client",
      "http://localhost/callback/codex-test-client",
    ],
    grant_types: ["authorization_code", "refresh_token"],
    response_types: ["code"],
    application_type: "native",
    token_endpoint_auth_method: "none",
  },
} as const;
type ClientName = keyof typeof documents;

describe("MCP clients that identify themselves", () => {
  let environment: AuthTestEnvironment;
  let withoutLocalhostDocuments: AuthTestEnvironment;
  const clientIds: string[] = Object.values(documents).map(
    (document) => document.client_id,
  );
  const fetcher: typeof fetch = (input) => {
    const url = input instanceof Request ? input.url : String(input);
    const document = Object.values(documents).find(
      (candidate) => candidate.client_id === url,
    );
    return Promise.resolve(
      document ? Response.json(document) : new Response(null, { status: 404 }),
    );
  };

  beforeAll(async () => {
    environment = await createAuthTestEnvironment({ fetcher });
    withoutLocalhostDocuments = await createAuthTestEnvironment({
      fetcher,
      allowDocumentLocalhostRedirects: false,
    });
  });

  // The provider stores accepted documents, so each case starts without them.
  beforeEach(() => forgetClients());

  afterAll(async () => {
    await forgetClients();
    await withoutLocalhostDocuments.close();
    await environment.close();
  });

  async function forgetClients(): Promise<void> {
    await environment.pool.query(
      "DELETE FROM authfn_oauth_provider_document_clients WHERE id = ANY($1::text[])",
      [clientIds],
    );
    await environment.pool.query(
      "DELETE FROM oauth_consent_requests WHERE params->>'client_id' = ANY($1::text[])",
      [clientIds],
    );
  }

  const authorize = (clientId: string, redirectUri: string, server = environment) =>
    server.request(
      `/auth/oauth/authorize?${new URLSearchParams({
        response_type: "code",
        client_id: clientId,
        redirect_uri: redirectUri,
        resource: "https://mcp.skillplane.dev/mcp",
        scope: "skills:read",
        state: "client-state",
        code_challenge: "c".repeat(43),
        code_challenge_method: "S256",
      }).toString()}`,
      { method: "GET" },
    );

  async function expectSignIn(name: ClientName, redirectUri: string): Promise<void> {
    const response = await authorize(documents[name].client_id, redirectUri);
    expect(response.status, await response.clone().text()).toBe(302);
    expect(response.headers.get("location")).toContain("/sign-in?next=");
  }

  async function expectRefusal(
    name: ClientName,
    redirectUri: string,
    server = environment,
  ): Promise<void> {
    const response = await authorize(documents[name].client_id, redirectUri, server);
    expect(response.status).toBe(400);
    expect(response.headers.get("location")).toBeNull();
  }

  it.each<[ClientName, string]>([
    ["Linear", "https://linear.app/connect/mcp/callback"],
    ["Claude", "https://claude.ai/api/mcp/auth_callback"],
    ["VS Code", "http://127.0.0.1:33418/"],
    ["VS Code", "https://vscode.dev/redirect"],
  ])("accepts the metadata document of %s for %s", (name, redirectUri) =>
    expectSignIn(name, redirectUri),
  );

  describe("metadata documents that list http://localhost", () => {
    const redirects: [ClientName, string][] = [
      ["Claude Code", "http://localhost:49188/callback"],
      ["Claude Code", "http://127.0.0.1:49188/callback"],
      ["Codex", "http://localhost:49188/callback/codex-test-client"],
      ["Codex", "http://127.0.0.1:49188/callback/codex-test-client"],
    ];

    it.each(redirects)("are accepted on any port: %s at %s", (name, redirectUri) =>
      expectSignIn(name, redirectUri),
    );

    it.each(redirects)(
      "are refused as a whole with the setting off: %s at %s",
      (name, redirectUri) =>
        expectRefusal(name, redirectUri, withoutLocalhostDocuments),
    );

    it.each([
      "http://localhost:49188/other",
      "http://localhost.example.test:49188/callback",
      "https://localhost:49188/callback",
    ])("match on everything but the port: %s", (redirectUri) =>
      expectRefusal("Claude Code", redirectUri),
    );
  });

  it("registers Cursor's redirect URIs and refuses other app schemes", async () => {
    const register = (redirectUris: readonly string[]) =>
      environment.request("/auth/oauth/register", {
        body: {
          client_name: "Cursor",
          redirect_uris: redirectUris,
          grant_types: ["authorization_code", "refresh_token"],
          response_types: ["code"],
          token_endpoint_auth_method: "none",
        },
      });
    const redirectUris = [
      "cursor://anysphere.cursor-mcp/oauth/callback",
      "https://www.cursor.com/agents/mcp/oauth/callback",
      "http://localhost:8787/callback",
    ];
    const registered = await register(redirectUris);
    expect(registered.status, await registered.clone().text()).toBe(201);
    const { client_id: clientId } = (await registered.json()) as {
      readonly client_id: string;
    };
    clientIds.push(clientId);
    try {
      for (const redirectUri of redirectUris) {
        expect((await authorize(clientId, redirectUri)).status).toBe(302);
      }
    } finally {
      await environment.pool.query(
        "DELETE FROM authfn_oauth_provider_clients WHERE id = $1",
        [clientId],
      );
    }
    const refused = await register(["other-app://callback.example/oauth"]);
    expect(refused.status).toBe(400);
    await expect(refused.json()).resolves.toMatchObject({
      error: "invalid_redirect_uri",
    });
  });
});
