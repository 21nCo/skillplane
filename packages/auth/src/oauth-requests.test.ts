import type { AuthFnRuntimeConfig } from "authfn";
import { createAuthFnRouter } from "authfn/http/router";
import type { Pool } from "pg";
import { describe, expect, it, vi } from "vitest";
import { handleOAuthRequest } from "./oauth-requests.js";
import type { OAuthRuntime } from "./oauth-runtime.js";

vi.mock("./oauth-audit.js", () => ({
  copyOAuthLifecycleEventsSafely: vi.fn(),
}));

const issuer = "https://app.skillplane.dev";
const firstClient = "https://first-client.example.test/client.json";
const secondClient = "https://second-client.example.test/client.json";
const network = "198.51.100.42";
const requestLimit = 60;

function createRequestFixture() {
  const counters = new Map<string, number>();
  // Keep the production limiter and its key construction. Provide only the
  // increment result that its PostgreSQL adapter would return.
  const query = vi.fn(async (sql: string, [key, amount]: [string, number]) => {
    if (!sql.startsWith("INSERT INTO sf_kv ") || !sql.endsWith("RETURNING value")) {
      throw new Error("Unexpected rate-limit query");
    }
    const count = (counters.get(key) ?? 0) + amount;
    counters.set(key, count);
    return { rows: [{ value: String(count) }] };
  });
  const fetcher = vi.fn<typeof fetch>(async () => new Response(null, { status: 204 }));
  const runtime: OAuthRuntime = {
    pool: { query } as unknown as Pool,
    store: {} as OAuthRuntime["store"],
    issuer,
    resource: "https://mcp.skillplane.dev/mcp",
    tokenPepper: "test-oauth-pepper",
    fetcher,
    allowDocumentLocalhostRedirects: true,
    now: () => new Date(0),
    emit: vi.fn(),
  };
  const router = createAuthFnRouter(
    { plugins: [] } as unknown as AuthFnRuntimeConfig,
    {},
    [
      {
        method: "GET",
        path: "/oauth/authorize",
        handler: (request) =>
          runtime.fetcher(new URL(request.url).searchParams.get("client_id") ?? ""),
      },
      {
        method: "POST",
        path: "/oauth/token",
        handler: async (request) => {
          const form = new URLSearchParams(await request.text());
          return runtime.fetcher(form.get("client_id") ?? "");
        },
      },
    ],
  );
  const dispatch = (request: Request) =>
    handleOAuthRequest(runtime, request, router, (accepted) => router.handle(accepted));

  const authorize = (clientId = firstClient, clientNetwork = network) => {
    const url = new URL("/auth/oauth/authorize", issuer);
    url.searchParams.set("client_id", clientId);
    return dispatch(
      new Request(url, { headers: { "cf-connecting-ip": clientNetwork } }),
    );
  };
  const token = (clientId = firstClient, clientNetwork = network) =>
    dispatch(
      new Request(new URL("/auth/oauth/token", issuer), {
        method: "POST",
        headers: { "cf-connecting-ip": clientNetwork },
        body: new URLSearchParams({
          grant_type: "authorization_code",
          client_id: clientId,
        }),
      }),
    );
  return { authorize, token, fetcher };
}

async function consumeAllowance(send: () => Promise<Response>) {
  const statuses: number[] = [];
  for (let index = 0; index < requestLimit; index++) {
    statuses.push((await send()).status);
  }
  expect(statuses).toEqual(Array(requestLimit).fill(204));
}

describe("OAuth request rate limits", () => {
  it("shares each endpoint quota across client IDs on the same network", async () => {
    const { authorize, token } = createRequestFixture();
    await consumeAllowance(authorize);

    expect((await authorize(secondClient)).status).toBe(429);
    expect((await authorize(secondClient, "198.51.100.43")).status).toBe(204);

    await consumeAllowance(token);
    expect((await token(secondClient)).status).toBe(429);
    expect((await token(secondClient, "198.51.100.43")).status).toBe(204);
  });

  it("gives the authorization and token endpoints their own quotas", async () => {
    const { authorize, token } = createRequestFixture();
    await consumeAllowance(authorize);
    expect((await authorize()).status).toBe(429);

    await consumeAllowance(token);
    expect((await token()).status).toBe(429);
  });

  it("refuses requests before fetching a client document", async () => {
    const { authorize, token, fetcher } = createRequestFixture();
    await consumeAllowance(authorize);
    await consumeAllowance(token);
    expect(fetcher).toHaveBeenCalledWith(firstClient);
    fetcher.mockClear();

    expect((await authorize(secondClient)).status).toBe(429);
    expect((await token(secondClient)).status).toBe(429);
    expect(fetcher).not.toHaveBeenCalled();
  });
});
