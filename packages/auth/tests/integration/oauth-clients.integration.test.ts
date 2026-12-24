import { afterAll, beforeAll, describe, expect, it } from "vitest";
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
  const clientIds: string[] = Object.values(documents).map(
    (document) => document.client_id,
  );

  beforeAll(async () => {
    environment = await createAuthTestEnvironment({
      fetcher: (input) => {
        const url = input instanceof Request ? input.url : String(input);
        const document = Object.values(documents).find(
          (candidate) => candidate.client_id === url,
        );
        return Promise.resolve(
          document ? Response.json(document) : new Response(null, { status: 404 }),
        );
      },
    });
    await forgetClients();
  });

  afterAll(async () => {
    await forgetClients();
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

  const authorize = (clientId: string, redirectUri: string) =>
    environment.request(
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

  it("accepts Linear's metadata document", () =>
    expectSignIn("Linear", "https://linear.app/connect/mcp/callback"));

  // `@authfn/oauth-provider` 0.6.0 refuses these four documents, so each case is
  // expected to fail. They turn red once the release that resolves AUTH-201 is
  // installed; change them to plain `it` then. Sign-in for these clients is not
  // finished before that.
  describe("waiting on AUTH-201", () => {
    it.fails.each<[ClientName, string]>([
      ["Claude", "https://claude.ai/api/mcp/auth_callback"],
      ["Claude Code", "http://localhost:49188/callback"],
      ["VS Code", "http://127.0.0.1:33418/"],
      ["Codex", "http://127.0.0.1:49188/callback/codex-test-client"],
    ])("accepts the metadata document of %s", expectSignIn);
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
