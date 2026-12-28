import {
  AUTH_CSRF_HEADER,
  CONNECTION_LIFETIME_MS,
  copyOAuthLifecycleEvents,
  type OAuthRuntime,
} from "@skillplane/auth";
import { createDatabaseClient } from "@skillplane/db";
import { purgeTenantFixture, seedTenantFixture } from "@skillplane/testing";
import { createHash, createHmac } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  OAUTH_ISSUER,
  OAUTH_PEPPER,
  OAUTH_RESOURCE,
  oauthForm,
  sessionCookie,
  startOAuthTestEnvironment,
  verifyTestAccessToken,
  type OAuthTestEnvironment,
  type RegisteredTestClient,
} from "../support/oauth-test-environment.test.support.js";

interface TokenPair {
  readonly access_token: string;
  readonly refresh_token: string;
}

interface AuditRow {
  readonly id: string;
  readonly event_type: string;
  readonly outcome: string;
  readonly occurred_at: Date;
  readonly metadata: Readonly<Record<string, unknown>>;
}

const verifier = `provider-verifier-${"f".repeat(50)}`;
const authorizationParams = (client: RegisteredTestClient) => ({
  response_type: "code",
  client_id: client.clientId,
  redirect_uri: client.redirectUri,
  resource: OAUTH_RESOURCE,
  scope: "skills:read",
  state: "provider-state",
  code_challenge: createHash("sha256").update(verifier).digest("base64url"),
  code_challenge_method: "S256",
});

describe("Skillplane rules around the OAuth provider", () => {
  let environment: OAuthTestEnvironment;
  let client: RegisteredTestClient;

  beforeAll(async () => {
    environment = await startOAuthTestEnvironment("provider");
    client = await environment.registerClient({ name: "Provider Agent" });
  });

  afterAll(async () => {
    await environment.close();
  });

  const post = (path: string, body: object, cookie = environment.cookie) =>
    environment.app.fetch(
      new Request(`${OAUTH_ISSUER}${path}`, {
        method: "POST",
        headers: {
          cookie,
          [AUTH_CSRF_HEADER]: environment.fixture.csrfToken,
          "content-type": "application/json",
        },
        body: JSON.stringify(body),
      }),
    );

  async function openConsent(params: Record<string, string>): Promise<string> {
    const url = new URL(`${OAUTH_ISSUER}/auth/oauth/authorize`);
    url.search = new URLSearchParams(params).toString();
    const response = await environment.app.fetch(
      new Request(url, { headers: { cookie: environment.cookie } }),
    );
    expect(response.status).toBe(302);
    const location = new URL(response.headers.get("location") ?? "");
    expect(location.pathname).toBe("/oauth/consent");
    return location.searchParams.get("request") ?? "";
  }

  const details = (request: string, cookie: string) =>
    environment.app.fetch(
      new Request(
        `${OAUTH_ISSUER}/auth/oauth/consent?request=${encodeURIComponent(request)}`,
        { headers: { cookie } },
      ),
    );

  async function connect(): Promise<TokenPair> {
    const exchange = await environment.exchangeCode(
      await environment.authorize(client, "skills:read"),
    );
    expect(exchange.status, await exchange.clone().text()).toBe(200);
    return (await exchange.json()) as TokenPair;
  }

  const refresh = (
    token: string,
    clientId = client.clientId,
    path = "/auth/oauth/token",
  ) =>
    environment.app.fetch(
      new Request(
        `${OAUTH_ISSUER}${path}`,
        oauthForm({
          grant_type: "refresh_token",
          client_id: clientId,
          refresh_token: token,
          resource: OAUTH_RESOURCE,
        }),
      ),
    );

  async function audits(eventType: string): Promise<readonly AuditRow[]> {
    const result = await environment.services.database.pool.query<AuditRow>(
      `SELECT id, event_type, outcome, occurred_at, metadata
         FROM control_plane_audit_events
        WHERE user_id = $1 AND event_type = $2
        ORDER BY occurred_at DESC, id`,
      [environment.fixture.userId, eventType],
    );
    return result.rows;
  }

  async function grantId(accessToken: string): Promise<string> {
    return (await verifyTestAccessToken(environment, accessToken))?.grantId ?? "";
  }

  it.each(["/auth/oauth/authorize", "/auth/oauth/authorize/"])(
    "takes decisions only through the consent page, not at %s",
    async (path) => {
      const response = await post(path, {
        ...authorizationParams(client),
        decision: "approve",
      });
      expect(response.status).toBe(405);
      const text = await response.text();
      expect(JSON.parse(text)).toMatchObject({ error: "invalid_request" });
      expect(text).not.toContain("oac_");
    },
  );

  it("refuses a token request over the body limit without reading all of it", async () => {
    let sent = 0;
    const chunk = new TextEncoder().encode("a".repeat(16 * 1024));
    const response = await environment.app.fetch(
      new Request(`${OAUTH_ISSUER}/auth/oauth/token`, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new ReadableStream({
          pull(controller) {
            sent += 1;
            if (sent > 1_000) controller.close();
            else controller.enqueue(chunk);
          },
        }),
        duplex: "half",
      } as RequestInit),
    );
    expect(response.status).toBe(413);
    await expect(response.json()).resolves.toMatchObject({ error: "invalid_request" });
    expect(sent).toBeLessThan(100);
  });

  it("asks for every scope when the client names none", async () => {
    const params = Object.entries(authorizationParams(client)).filter(
      ([name]) => name !== "scope",
    );
    const response = await details(
      await openConsent(Object.fromEntries(params)),
      environment.cookie,
    );
    await expect(response.json()).resolves.toMatchObject({
      scopes: [
        "skills:read",
        "skills:write",
        "skills:amend",
        "skills:publish",
        "contexts:read",
        "contexts:write",
        "audit:read",
      ],
    });
  });

  it("answers one consent request once and only for the user who opened it", async () => {
    const otherSuffix = `oauth-provider-other-${crypto.randomUUID().slice(0, 8)}`;
    const other = await seedTenantFixture(environment.databaseUrl, otherSuffix);
    try {
      const request = await openConsent(authorizationParams(client));
      expect((await details(request, sessionCookie(other))).status).toBe(400);
      expect((await details(request, environment.cookie)).status).toBe(200);

      const decisions = await Promise.all([
        post("/auth/oauth/consent", { request, approved: true }),
        post("/auth/oauth/consent", { request, approved: true }),
      ]);
      expect(decisions.map((response) => response.status).sort()).toEqual([200, 400]);
      expect(
        (await post("/auth/oauth/consent", { request, approved: false })).status,
      ).toBe(400);
    } finally {
      await purgeTenantFixture(environment.databaseUrl, otherSuffix);
    }
  });

  it("keeps the consent request usable when the decision is not recorded", async () => {
    const request = await openConsent(authorizationParams(client));
    const withoutClient = async (operation: () => Promise<void>) => {
      const pool = environment.services.database.pool;
      const table = "authfn_oauth_provider_clients";
      const hidden = `${client.clientId}-hidden`;
      await pool.query(`UPDATE ${table} SET id = $2 WHERE id = $1`, [
        client.clientId,
        hidden,
      ]);
      try {
        await operation();
      } finally {
        await pool.query(`UPDATE ${table} SET id = $2 WHERE id = $1`, [
          hidden,
          client.clientId,
        ]);
      }
    };
    await withoutClient(async () => {
      const failed = await post("/auth/oauth/consent", { request, approved: true });
      expect(failed.status).toBe(400);
    });
    const retried = await post("/auth/oauth/consent", { request, approved: true });
    expect(retried.status, await retried.clone().text()).toBe(200);
  });

  it("does not offer an approval again when its outcome is unknown", async () => {
    const request = await openConsent(authorizationParams(client));
    const { router } = environment.services.auth.authfn;
    const handle = router.handle.bind(router);
    const spy = vi.spyOn(router, "handle").mockImplementation(async (incoming) => {
      const response = await handle(incoming);
      return new URL(incoming.url).pathname === "/auth/oauth/authorize"
        ? new Response(null, { status: 500 })
        : response;
    });
    try {
      const failed = await post("/auth/oauth/consent", { request, approved: true });
      expect(failed.status).toBe(500);
    } finally {
      spy.mockRestore();
    }
    const repeated = await post("/auth/oauth/consent", { request, approved: true });
    expect(repeated.status).toBe(400);
  });

  it("records a refused consent in the audit ledger", async () => {
    const request = await openConsent(authorizationParams(client));
    const response = await post("/auth/oauth/consent", { request, approved: false });
    expect(response.status).toBe(200);
    expect((await audits("oauth.consent.denied"))[0]).toMatchObject({
      outcome: "denied",
      metadata: { resource: OAUTH_RESOURCE, scopes: ["skills:read"] },
    });
  });

  it("ends a connection 30 days after approval however often it was refreshed", async () => {
    const pool = environment.services.database.pool;
    const first = await connect();
    const rotated = await refresh(first.refresh_token);
    expect(rotated.status).toBe(200);
    const current = (await rotated.json()) as TokenPair;
    const id = await grantId(current.access_token);
    const age = (milliseconds: number) =>
      pool.query(
        "UPDATE authfn_oauth_provider_grants SET created_at = $2 WHERE id = $1",
        [id, new Date(Date.now() - milliseconds)],
      );

    await age(CONNECTION_LIFETIME_MS + 1_000);
    for (const path of ["/auth/oauth/token", "/auth/oauth/token/"]) {
      const ended = await refresh(current.refresh_token, client.clientId, path);
      expect(ended.status).toBe(400);
      await expect(ended.json()).resolves.toMatchObject({ error: "invalid_grant" });
    }
    // The refusal used nothing up: the same token still works in a younger grant.
    await age(CONNECTION_LIFETIME_MS - 60_000);
    expect((await refresh(current.refresh_token)).status).toBe(200);

    // Reuse of an old token is still noticed after the 30 days.
    await age(CONNECTION_LIFETIME_MS + 1_000);
    expect((await refresh(first.refresh_token)).status).toBe(400);
    expect(
      (await audits("oauth.refresh.reuse_detected")).map((row) => row.metadata.grantId),
    ).toContain(id);
  });

  it("copies each lifecycle event once, with its time and scopes", async () => {
    const tokens = await connect();
    const id = await grantId(tokens.access_token);
    const granted = (await audits("oauth.consent.granted")).filter(
      (row) => row.metadata.grantId === id,
    );
    expect(granted).toHaveLength(1);
    expect(granted[0]).toMatchObject({
      outcome: "success",
      metadata: { resource: OAUTH_RESOURCE, scopes: ["skills:read"] },
    });

    const pool = environment.services.database.pool;
    const grant = await pool.query<{ created_at: Date }>(
      "SELECT created_at FROM authfn_oauth_provider_grants WHERE id = $1",
      [id],
    );
    const createdAt = grant.rows[0]?.created_at.getTime() ?? Number.NaN;
    const occurredAt = granted[0]?.occurred_at.getTime() ?? Number.NaN;
    // The approval is recorded just before it creates its grant.
    expect(occurredAt).toBeLessThanOrEqual(createdAt);
    expect(createdAt - occurredAt).toBeLessThan(5_000);
    await copyOAuthLifecycleEvents(environment.services.auth.oauth);
    expect(
      (await audits("oauth.consent.granted")).filter(
        (row) => row.metadata.grantId === id,
      ),
    ).toHaveLength(1);
  });

  it("names no grant when two approvals of one client overlap", async () => {
    const { adapter } = environment.services.database;
    const create = adapter.create.bind(adapter);
    const overlapping = await environment.registerClient({ name: "Overlap Agent" });
    let second: Promise<unknown> | undefined;
    // The first approval has stored its event but no grant when the second runs.
    const spy = vi.spyOn(adapter, "create").mockImplementation((async (
      query: Parameters<typeof create>[0],
    ) => {
      if (query.model === "oauth_provider_consents" && !second) {
        second = environment.authorize(overlapping, "contexts:read");
        await second;
      }
      return create(query);
    }) as typeof adapter.create);
    await environment
      .authorize(overlapping, "skills:read")
      .finally(() => spy.mockRestore());
    await copyOAuthLifecycleEvents(environment.services.auth.oauth);

    const { pool } = environment.services.database;
    const recorded = await pool.query<{ metadata: AuditRow["metadata"] }>(
      `SELECT metadata FROM control_plane_audit_events
        WHERE event_type = 'oauth.consent.granted' AND resource_id = $1
        ORDER BY occurred_at`,
      [overlapping.clientId],
    );
    const grants = await pool.query<{ id: string }>(
      `SELECT id FROM authfn_oauth_provider_grants
        WHERE client_id = $1 AND scopes = '["contexts:read"]'`,
      [overlapping.clientId],
    );
    // Only the second approval has exactly one grant between its start and its end.
    expect(recorded.rows.map((row) => row.metadata)).toEqual([
      { resource: OAUTH_RESOURCE },
      {
        resource: OAUTH_RESOURCE,
        grantId: grants.rows[0]?.id,
        scopes: ["contexts:read"],
      },
    ]);
  });

  it("keeps an event that could not be copied and copies it later", async () => {
    const runtime = environment.services.auth.oauth;
    const tokens = await connect();
    const id = await grantId(tokens.access_token);
    const { pool } = runtime;
    const auditDown = new Proxy(pool, {
      get(target, property) {
        if (property !== "query")
          return Reflect.get(target, property, target) as unknown;
        return (text: string, values?: unknown[]) =>
          text.includes("INSERT INTO control_plane_audit_events")
            ? Promise.reject(new Error("audit ledger unavailable"))
            : target.query(text, values);
      },
    });
    const failing: OAuthRuntime = { ...runtime, pool: auditDown };
    // Revoke through the provider alone, so only this test copies the event.
    const revoked = await environment.services.auth.authfn.router.handle(
      new Request(
        `${OAUTH_ISSUER}/auth/oauth/revoke`,
        oauthForm({ client_id: client.clientId, token: tokens.refresh_token }),
      ),
    );
    expect(revoked.status).toBe(200);
    const copied = async () =>
      (await audits("oauth.token.revoked")).filter(
        (row) => row.metadata.grantId === id,
      );

    await expect(copyOAuthLifecycleEvents(failing)).rejects.toThrow(
      "OAuth lifecycle events were not copied",
    );
    expect(await copied()).toHaveLength(0);
    await copyOAuthLifecycleEvents(runtime);
    expect(await copied()).toHaveLength(1);
  });

  it("records the scopes of the refresh that won a race", async () => {
    const tokens = await connect();
    const id = await grantId(tokens.access_token);
    // Refresh through the provider alone, so only this test copies the event.
    const rotated = await environment.services.auth.authfn.router.handle(
      new Request(
        `${OAUTH_ISSUER}/auth/oauth/token`,
        oauthForm({
          grant_type: "refresh_token",
          client_id: client.clientId,
          refresh_token: tokens.refresh_token,
          resource: OAUTH_RESOURCE,
        }),
      ),
    );
    expect(rotated.status).toBe(200);
    const { pool } = environment.services.database;
    const won = await pool.query<{ id: string }>(
      `SELECT id FROM authfn_oauth_provider_tokens
        WHERE grant_id = $1 AND kind = 'access' ORDER BY created_at DESC LIMIT 1`,
      [id],
    );
    await pool.query(
      `INSERT INTO authfn_oauth_provider_tokens
         (id, token_hash, kind, grant_id, client_id, user_id, resource, scopes,
          expires_at, source_id, issuing_claim_id, created_at)
       SELECT id || '_lost', token_hash || '_lost', kind, grant_id, client_id,
              user_id, resource, '["contexts:read"]'::jsonb, expires_at, source_id,
              'unclaimed', created_at
         FROM authfn_oauth_provider_tokens WHERE id = $1`,
      [won.rows[0]?.id],
    );
    // Rewrites the winner's row, so that the lost one is found first.
    await pool.query(
      "UPDATE authfn_oauth_provider_tokens SET scopes = scopes WHERE id = $1",
      [won.rows[0]?.id],
    );

    await copyOAuthLifecycleEvents(environment.services.auth.oauth);
    const recorded = (await audits("oauth.refresh.rotated")).filter(
      (row) => row.metadata.grantId === id,
    );
    expect(recorded.map((row) => row.metadata.scopes)).toEqual([["skills:read"]]);
  });

  it("records an event of a user who has no workspace yet", async () => {
    const runtime = environment.services.auth.oauth;
    const tokens = await connect();
    const id = await grantId(tokens.access_token);
    const { pool } = runtime;
    const withoutWorkspace = new Proxy(pool, {
      get(target, property) {
        if (property !== "query")
          return Reflect.get(target, property, target) as unknown;
        return (text: string, values?: unknown[]) =>
          text.includes("FROM workspace_memberships")
            ? Promise.resolve({ rows: [] })
            : target.query(text, values);
      },
    });
    const revoked = await environment.services.auth.authfn.router.handle(
      new Request(
        `${OAUTH_ISSUER}/auth/oauth/revoke`,
        oauthForm({ client_id: client.clientId, token: tokens.refresh_token }),
      ),
    );
    expect(revoked.status).toBe(200);
    await copyOAuthLifecycleEvents({ ...runtime, pool: withoutWorkspace });
    const rows = await pool.query<{ workspace_id: string | null }>(
      `SELECT workspace_id FROM control_plane_audit_events
        WHERE event_type = 'oauth.token.revoked' AND metadata->>'grantId' = $1`,
      [id],
    );
    expect(rows.rows).toEqual([{ workspace_id: null }]);
  });

  describe("with a queue of its own", () => {
    const schema = `oauth_queue_${crypto.randomUUID().replaceAll("-", "")}`;
    let database: ReturnType<typeof createDatabaseClient>;
    let runtime: OAuthRuntime;

    // Other test files copy from the shared queue, so these tests count in a queue
    // that only their own calls read.
    beforeAll(async () => {
      await environment.services.database.pool.query(
        `CREATE SCHEMA ${schema};
         CREATE TABLE ${schema}.authfn_oauth_provider_events
           (LIKE public.authfn_oauth_provider_events INCLUDING ALL);
         CREATE TABLE ${schema}.sf_kv (LIKE public.sf_kv INCLUDING ALL)`,
      );
      const url = new URL(environment.databaseUrl);
      url.searchParams.set("options", `-c search_path=${schema},public`);
      database = createDatabaseClient({ connectionString: url.toString() });
      const shared = environment.services.auth.oauth;
      runtime = {
        ...shared,
        pool: database.pool,
        store: { ...shared.store, database: database.adapter },
      };
    });

    beforeEach(async () => {
      await database.pool.query("DELETE FROM authfn_oauth_provider_events");
      await database.pool.query("DELETE FROM sf_kv");
    });

    afterAll(async () => {
      await database.close();
      await environment.services.database.pool.query(`DROP SCHEMA ${schema} CASCADE`);
    });

    /** Stores events 0 to `last`; only those from `committedFrom` on are finished. */
    const store = (last: number, committedFrom: number) =>
      database.pool.query(
        `INSERT INTO authfn_oauth_provider_events
           (id, kind, user_id, client_id, resource, witness_field, claim_id,
            occurred_at, committed_at, created_at)
         SELECT 'oev_limit_' || lpad(n::text, 3, '0'), 'oauth.token.revoked', $1, $2, $3,
                'generation', 'undecided', now(),
                CASE WHEN n < $5 THEN NULL ELSE now() END, now()
           FROM generate_series(0, $4) n`,
        [
          environment.fixture.userId,
          client.clientId,
          OAUTH_RESOURCE,
          last,
          committedFrom,
        ],
      );

    const waiting = async () =>
      (await database.pool.query("SELECT id FROM authfn_oauth_provider_events")).rows
        .length;

    it("copies at most 25 events in one call and the rest later", async () => {
      // The first event is not decided yet, so the first call copies only 24.
      await store(59, 1);
      const left: number[] = [];
      for (let call = 0; call < 3; call += 1) {
        await copyOAuthLifecycleEvents(runtime);
        left.push(await waiting());
      }
      expect(left).toEqual([36, 11, 1]);
    });

    it("copies a first disconnect that arrives between two calls", async () => {
      await store(29, 0);
      await copyOAuthLifecycleEvents(runtime);
      expect(await waiting()).toBe(5);
      // The ID of a client's first disconnect sorts before all other events.
      const id = `oev_000000000000ffffffff_${crypto.randomUUID()}`;
      await database.pool.query(
        `INSERT INTO authfn_oauth_provider_events
           (id, kind, user_id, client_id, resource, witness_field, claim_id,
            occurred_at, committed_at, created_at)
         VALUES ($1, 'oauth.consent.revoked', $2, 'test-first-disconnect', $3,
                 'generation', 'initial', now(), now(), now())`,
        [id, environment.fixture.userId, OAUTH_RESOURCE],
      );
      await copyOAuthLifecycleEvents(runtime);
      expect(await waiting()).toBe(1);
      await copyOAuthLifecycleEvents(runtime);
      expect(await waiting()).toBe(0);
      const recorded = await database.pool.query(
        "SELECT event_type FROM control_plane_audit_events WHERE id = $1",
        [`audit:${id}`],
      );
      expect(recorded.rows).toEqual([{ event_type: "oauth.consent.revoked" }]);
    });

    it("reaches every event behind many that are not decided", async () => {
      await store(200, 200);
      const findMany = database.adapter.findMany.bind(database.adapter);
      const read: number[] = [];
      const spy = vi.spyOn(database.adapter, "findMany").mockImplementation((async (
        query: Parameters<typeof findMany>[0],
      ) => {
        const rows = await findMany(query);
        if (query.model === "oauth_provider_events") read.push(rows.length);
        return rows;
      }) as typeof database.adapter.findMany);
      try {
        // 201 events, 25 in each call.
        for (let call = 0; call < 9; call += 1) await copyOAuthLifecycleEvents(runtime);
        expect(await waiting()).toBe(200);
        // One that is decided only after a call has passed it gets its turn again.
        await database.pool.query(
          `UPDATE authfn_oauth_provider_events SET committed_at = now()
            WHERE id = 'oev_limit_110'`,
        );
        for (let call = 0; call < 5; call += 1) await copyOAuthLifecycleEvents(runtime);
        expect(await waiting()).toBe(199);
        expect(read).toHaveLength(14);
        expect(Math.max(...read)).toBe(25);
      } finally {
        spy.mockRestore();
      }
    });
  });

  it("rejects refresh tokens issued before the cutover", async () => {
    const pool = environment.services.database.pool;
    const oldClient = `test-old-client-${crypto.randomUUID()}`;
    const oldToken = `spr_${"test-refresh-token".repeat(2)}`;
    await pool.query(
      `INSERT INTO authfn_oauth_clients (client_id, client_name, source)
       VALUES ($1, 'Old Agent', 'dynamic')`,
      [oldClient],
    );
    try {
      await pool.query(
        `INSERT INTO authfn_oauth_refresh_tokens
           (id, token_hash, family_id, user_id, client_id, resource, scopes, expires_at)
         VALUES ($1, $2, $1, $3, $1, $4, '["skills:read"]', now() + interval '30 days')`,
        [
          oldClient,
          createHmac("sha256", OAUTH_PEPPER).update(oldToken).digest("hex"),
          environment.fixture.userId,
          OAUTH_RESOURCE,
        ],
      );
      const known = await refresh(oldToken);
      expect(known.status).toBe(400);
      await expect(known.json()).resolves.toMatchObject({ error: "invalid_grant" });
      // The old registration is gone too. `invalid_client` is what makes an MCP
      // client drop it and register again.
      const unknown = await refresh(oldToken, oldClient);
      expect(unknown.status).toBe(400);
      await expect(unknown.json()).resolves.toMatchObject({ error: "invalid_client" });
    } finally {
      await pool.query("DELETE FROM authfn_oauth_clients WHERE client_id = $1", [
        oldClient,
      ]);
    }
  });

  it("limits token requests per network", async () => {
    const network = `203.0.113.${String((Date.now() % 200) + 1)}`;
    const attempt = () =>
      environment.app.fetch(
        new Request(`${OAUTH_ISSUER}/auth/oauth/token`, {
          ...oauthForm({ grant_type: "refresh_token", client_id: "test-unknown" }),
          headers: {
            "content-type": "application/x-www-form-urlencoded",
            "cf-connecting-ip": network,
          },
        }),
      );
    // Two windows can overlap the loop, so send more than both allow.
    let limited: Response | undefined;
    for (let index = 0; index < 125 && !limited; index += 1) {
      const response = await attempt();
      if (response.status === 429) limited = response;
    }
    expect(limited?.headers.get("retry-after")).toMatch(/^\d+$/u);
    await expect(limited?.json()).resolves.toMatchObject({
      error: "temporarily_unavailable",
    });
  });
});
