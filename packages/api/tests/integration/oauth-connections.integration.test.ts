import { AUTH_CSRF_HEADER } from "@skillplane/auth";
import {
  purgeTenantFixture,
  seedTenantFixture,
  type TenantFixture,
} from "@skillplane/testing";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
  OAUTH_ISSUER,
  OAUTH_RESOURCE,
  oauthForm,
  sessionCookie,
  startOAuthTestEnvironment,
  verifyTestAccessToken,
  type OAuthGrant,
  type OAuthTestEnvironment,
  type OAuthTestUser,
  type RegisteredTestClient,
} from "../support/oauth-test-environment.test.support.js";

interface TokenPair {
  readonly access_token: string;
  readonly refresh_token: string;
}

interface Connection {
  readonly consentId: string;
  readonly clientId: string;
  readonly clientName: string;
  readonly resource: string;
  readonly scopes: readonly string[];
  readonly grantedAt: string;
  readonly lastTokenIssuedAt: string | null;
}

const CONNECTIONS = `${OAUTH_ISSUER}/api/v1/me/oauth-connections`;

describe("OAuth connection listing and revocation", () => {
  let environment: OAuthTestEnvironment;
  let owner: OAuthTestUser;
  let otherFixture: TenantFixture;
  let other: OAuthTestUser;
  const otherSuffix = `oauth-connections-other-${crypto.randomUUID().slice(0, 8)}`;

  beforeAll(async () => {
    environment = await startOAuthTestEnvironment("connections");
    owner = { cookie: environment.cookie, csrfToken: environment.fixture.csrfToken };
    otherFixture = await seedTenantFixture(environment.databaseUrl, otherSuffix);
    other = { cookie: sessionCookie(otherFixture), csrfToken: otherFixture.csrfToken };
  });

  afterAll(async () => {
    await environment.close();
    await purgeTenantFixture(environment.databaseUrl, otherSuffix);
  });

  async function connect(
    client: RegisteredTestClient,
    as: OAuthTestUser = owner,
  ): Promise<TokenPair> {
    const grant = await environment.authorize(client, "skills:read", as);
    const exchange = await environment.exchangeCode(grant);
    expect(exchange.status, await exchange.clone().text()).toBe(200);
    return (await exchange.json()) as TokenPair;
  }

  function refresh(client: RegisteredTestClient, token: string): Promise<Response> {
    return environment.app.fetch(
      new Request(
        `${OAUTH_ISSUER}/auth/oauth/token`,
        oauthForm({
          grant_type: "refresh_token",
          client_id: client.clientId,
          refresh_token: token,
          resource: OAUTH_RESOURCE,
        }),
      ),
    );
  }

  async function list(as: OAuthTestUser = owner): Promise<Connection[]> {
    const response = await environment.app.fetch(
      new Request(CONNECTIONS, { headers: { cookie: as.cookie } }),
    );
    expect(response.status, await response.clone().text()).toBe(200);
    const body = (await response.json()) as {
      readonly data: { readonly connections: Connection[] };
    };
    return body.data.connections;
  }

  function revoke(consentId: string, as: OAuthTestUser = owner): Promise<Response> {
    return environment.app.fetch(
      new Request(`${CONNECTIONS}/${encodeURIComponent(consentId)}`, {
        method: "DELETE",
        headers: { cookie: as.cookie, [AUTH_CSRF_HEADER]: as.csrfToken },
      }),
    );
  }

  async function consentFor(
    client: RegisteredTestClient,
    as: OAuthTestUser = owner,
  ): Promise<Connection> {
    const connection = (await list(as)).find(
      (entry) => entry.clientId === client.clientId,
    );
    if (!connection) throw new Error(`No connection for ${client.clientId}`);
    return connection;
  }

  async function liveGrants(client: RegisteredTestClient): Promise<number> {
    const result = await environment.services.database.pool.query(
      `SELECT id FROM authfn_oauth_provider_grants
        WHERE user_id = $1 AND client_id = $2 AND revoked_at IS NULL`,
      [environment.fixture.userId, client.clientId],
    );
    return result.rows.length;
  }

  async function revocationAudits(consentId: string) {
    const result = await environment.services.database.pool.query<{
      event_type: string;
      resource_type: string;
      resource_id: string;
      metadata: Record<string, unknown>;
    }>(
      `SELECT event_type, resource_type, resource_id, metadata
         FROM control_plane_audit_events
        WHERE event_type = 'oauth.consent.revoked'
          AND metadata->>'consentId' = $1`,
      [consentId],
    );
    return result.rows;
  }

  it("lists only the caller's active consents with client and token details", async () => {
    const client = await environment.registerClient({ name: "Listing Agent" });
    await connect(client);
    await connect(client, other);

    const mine = await list();
    const entry = mine.find((connection) => connection.clientId === client.clientId);
    expect(entry).toMatchObject({
      consentId: expect.stringMatching(/^ocn_/u),
      clientName: "Listing Agent",
      resource: OAUTH_RESOURCE,
      scopes: ["skills:read"],
    });
    expect(Date.parse(entry?.grantedAt ?? "")).not.toBeNaN();
    expect(Date.parse(entry?.lastTokenIssuedAt ?? "")).not.toBeNaN();

    const theirs = await consentFor(client, other);
    expect(theirs.consentId).not.toBe(entry?.consentId);
    expect(mine.map((connection) => connection.consentId)).not.toContain(
      theirs.consentId,
    );
    expect(JSON.stringify(mine)).not.toMatch(/oat_|ort_|oac_/u);
  });

  it("revokes the consent and every token family the user holds for the client", async () => {
    const client = await environment.registerClient({ name: "Revoked Agent" });
    const first = await connect(client);
    const second = await connect(client);
    const othersTokens = await connect(client, other);
    const unrelated = await connect(
      await environment.registerClient({ name: "Unrelated Agent" }),
    );
    const consent = await consentFor(client);
    // An access-only RFC 7009 revoke leaves that family's refresh token live;
    // the consent sweep must still reach it.
    const accessOnly = await environment.app.fetch(
      new Request(
        `${OAUTH_ISSUER}/auth/oauth/revoke`,
        oauthForm({
          client_id: client.clientId,
          token: first.access_token,
          token_type_hint: "access_token",
        }),
      ),
    );
    expect(accessOnly.status).toBe(200);

    const response = await revoke(consent.consentId);
    expect(response.status).toBe(204);
    expect(await response.text()).toBe("");

    for (const tokens of [first, second]) {
      await expect(
        verifyTestAccessToken(environment, tokens.access_token),
      ).resolves.toBeNull();
      const refreshed = await refresh(client, tokens.refresh_token);
      expect(refreshed.status).toBe(400);
      await expect(refreshed.json()).resolves.toMatchObject({ error: "invalid_grant" });
    }
    expect(await liveGrants(client)).toBe(0);
    expect((await list()).map((entry) => entry.consentId)).not.toContain(
      consent.consentId,
    );

    // Another user's grant to the same client and this user's other clients stay.
    await expect(
      verifyTestAccessToken(environment, othersTokens.access_token),
    ).resolves.toMatchObject({ userId: otherFixture.userId });
    await expect(
      verifyTestAccessToken(environment, unrelated.access_token),
    ).resolves.toMatchObject({ userId: environment.fixture.userId });
    expect((await refresh(client, othersTokens.refresh_token)).status).toBe(200);

    const audits = await revocationAudits(consent.consentId);
    expect(audits).toHaveLength(1);
    expect(audits[0]).toMatchObject({
      resource_type: "oauth_client",
      resource_id: client.clientId,
      metadata: {
        consentId: consent.consentId,
        clientId: client.clientId,
        resource: OAUTH_RESOURCE,
      },
    });
    const serialized = JSON.stringify(audits);
    for (const secret of [
      first.access_token,
      first.refresh_token,
      second.refresh_token,
    ])
      expect(serialized).not.toContain(secret);
    expect(serialized).not.toMatch(/oat_|ort_|oac_|[a-f0-9]{64}/u);
  });

  it("refuses an authorization code issued before the revocation", async () => {
    const client = await environment.registerClient({ name: "Pending Code Agent" });
    await connect(client);
    const pending: OAuthGrant = await environment.authorize(client, "skills:read");
    const consent = await consentFor(client);

    expect((await revoke(consent.consentId)).status).toBe(204);
    const exchange = await environment.exchangeCode(pending);
    expect(exchange.status).toBe(400);
    await expect(exchange.json()).resolves.toMatchObject({ error: "invalid_grant" });

    // Granting again restores the connection with new tokens.
    const renewed = await connect(client);
    await expect(
      verifyTestAccessToken(environment, renewed.access_token),
    ).resolves.toMatchObject({ clientId: client.clientId });
  });

  it("returns 404 for another user's or an unknown consent and changes nothing", async () => {
    const client = await environment.registerClient({ name: "Foreign Agent" });
    const theirs = await connect(client, other);
    const foreign = await consentFor(client, other);

    for (const consentId of [
      foreign.consentId,
      "ocn_AAAAAAAAAAAAAAAAAAAAAAAA",
      "not-a-consent",
      `${foreign.consentId}%00`,
    ]) {
      const response = await revoke(consentId);
      expect(response.status).toBe(404);
      await expect(response.json()).resolves.toMatchObject({
        ok: false,
        error: { code: "NOT_FOUND" },
      });
    }
    expect((await consentFor(client, other)).consentId).toBe(foreign.consentId);
    await expect(
      verifyTestAccessToken(environment, theirs.access_token),
    ).resolves.toMatchObject({ userId: otherFixture.userId });
    expect(await revocationAudits(foreign.consentId)).toHaveLength(0);
  });

  it("answers a repeated or racing revocation with 204 and one state change", async () => {
    const client = await environment.registerClient({ name: "Racing Agent" });
    await connect(client);
    const consent = await consentFor(client);

    const raced = await Promise.all([
      revoke(consent.consentId),
      revoke(consent.consentId),
    ]);
    expect(raced.map((response) => response.status)).toEqual([204, 204]);
    expect((await revoke(consent.consentId)).status).toBe(204);
    expect(await liveGrants(client)).toBe(0);
    expect(await revocationAudits(consent.consentId)).toHaveLength(1);
  });

  /** Runs `before` once, just before the provider first writes to a grant. */
  async function beforeGrantRevocation(
    before: () => Promise<unknown>,
    operation: () => Promise<Response>,
  ): Promise<Response> {
    const { adapter } = environment.services.database;
    const write = adapter.updateMany.bind(adapter);
    let pending = true;
    const spy = vi.spyOn(adapter, "updateMany").mockImplementation(async (query) => {
      if (pending && query.model === "oauth_provider_grants") {
        pending = false;
        await before();
      }
      return write(query);
    });
    try {
      return await operation();
    } finally {
      spy.mockRestore();
    }
  }

  it("records one end when a second revocation starts inside the first", async () => {
    const client = await environment.registerClient({ name: "Overlapping Agent" });
    await connect(client);
    const { consentId } = await consentFor(client);

    let inner: Response | undefined;
    const outer = await beforeGrantRevocation(
      async () => {
        inner = await revoke(consentId);
      },
      () => revoke(consentId),
    );
    expect([outer.status, inner?.status]).toEqual([204, 204]);
    expect(await liveGrants(client)).toBe(0);
    expect(await revocationAudits(consentId)).toHaveLength(1);

    // The next connection is another one, so its end is recorded too.
    await connect(client);
    expect((await revoke(consentId)).status).toBe(204);
    expect(await revocationAudits(consentId)).toHaveLength(2);
  });

  it("keeps a connection listed until its tokens are revoked", async () => {
    const client = await environment.registerClient({ name: "Half-revoked Agent" });
    const tokens = await connect(client);
    const { consentId } = await consentFor(client);

    const failed = await beforeGrantRevocation(
      () => Promise.reject(new Error("database unavailable")),
      () => revoke(consentId),
    );
    expect(failed.status).toBe(500);
    expect(await liveGrants(client)).toBe(1);
    expect(await consentFor(client)).toMatchObject({
      consentId,
      scopes: ["skills:read"],
    });

    expect((await revoke(consentId)).status).toBe(204);
    await expect(
      verifyTestAccessToken(environment, tokens.access_token),
    ).resolves.toBeNull();
    expect((await list()).map((entry) => entry.consentId)).not.toContain(consentId);
    expect(await revocationAudits(consentId)).toHaveLength(1);
  });

  it("records a disconnect only once its tokens are revoked", async () => {
    const client = await environment.registerClient({
      name: "Unfinished Agent",
      network: "203.0.113.7",
    });
    const tokens = await connect(client);
    const { consentId } = await consentFor(client);
    const failed = await beforeGrantRevocation(
      () => Promise.reject(new Error("database unavailable")),
      () => revoke(consentId),
    );
    expect(failed.status).toBe(500);

    // Any OAuth request copies the events that are waiting.
    expect((await refresh(client, "unknown-token")).status).toBe(400);
    await expect(
      verifyTestAccessToken(environment, tokens.access_token),
    ).resolves.not.toBeNull();
    expect(await revocationAudits(consentId)).toHaveLength(0);

    expect((await revoke(consentId)).status).toBe(204);
    expect(await revocationAudits(consentId)).toHaveLength(1);
  });

  /** Makes every write to the audit ledger fail until the result is called. */
  function takeLedgerDown(): () => void {
    const { pool } = environment.services.database;
    const query = pool.query.bind(pool) as (...input: unknown[]) => unknown;
    const spy = vi
      .spyOn(pool, "query")
      .mockImplementation(((...input: unknown[]) =>
        String(input[0]).includes("INSERT INTO control_plane_audit_events")
          ? Promise.reject(new Error("audit ledger unavailable"))
          : query(...input)) as never);
    return () => spy.mockRestore();
  }

  async function whileLedgerIsDown<T>(operation: () => Promise<T>): Promise<T> {
    const restore = takeLedgerDown();
    try {
      return await operation();
    } finally {
      restore();
    }
  }

  function deleteAccountOf(as: OAuthTestUser): Promise<Response> {
    return environment.app.fetch(
      new Request(`${OAUTH_ISSUER}/auth/account`, {
        method: "DELETE",
        headers: { cookie: as.cookie, [AUTH_CSRF_HEADER]: as.csrfToken },
      }),
    );
  }

  describe("deleting an account with an event that was not copied", () => {
    const suffix = `oauth-deletion-${crypto.randomUUID().slice(0, 8)}`;
    let fixture: TenantFixture;
    let user: OAuthTestUser;

    beforeAll(async () => {
      fixture = await seedTenantFixture(environment.databaseUrl, suffix);
      user = { cookie: sessionCookie(fixture), csrfToken: fixture.csrfToken };
      const client = await environment.registerClient({
        name: "Deleted User Agent",
        network: "203.0.113.7",
      });
      await whileLedgerIsDown(() => connect(client, user));
    });

    afterAll(() => purgeTenantFixture(environment.databaseUrl, suffix));

    const deleteAccount = () => deleteAccountOf(user);

    async function rows(sql: string): Promise<number> {
      const { pool } = environment.services.database;
      return (await pool.query(sql, [fixture.userId])).rows.length;
    }
    const events = () =>
      rows("SELECT 1 FROM authfn_oauth_provider_events WHERE user_id = $1");
    const audits = () =>
      rows(`SELECT 1 FROM control_plane_audit_events
             WHERE user_id = $1 AND event_type = 'oauth.consent.granted'`);

    // Not read through the API: a signed-in request gives the user a personal
    // workspace, and an account that owns one cannot be deleted.
    const stored = async () => ({
      users: await rows("SELECT 1 FROM authfn_users WHERE id = $1"),
      sessions: await rows("SELECT 1 FROM authfn_sessions WHERE user_id = $1"),
      consents: await rows(
        "SELECT 1 FROM authfn_oauth_provider_consents WHERE user_id = $1",
      ),
      liveGrants: await rows(
        `SELECT 1 FROM authfn_oauth_provider_grants
          WHERE user_id = $1 AND revoked_at IS NULL`,
      ),
      tokens: await rows(
        "SELECT 1 FROM authfn_oauth_provider_tokens WHERE user_id = $1",
      ),
    });

    it("refuses with 503 and deletes nothing while it cannot be copied", async () => {
      const before = await stored();
      expect(before).toEqual({
        users: 1,
        sessions: 1,
        consents: 1,
        liveGrants: 1,
        tokens: 2,
      });
      expect(await events()).toBe(1);
      const refused = await whileLedgerIsDown(deleteAccount);
      expect(refused.status, await refused.clone().text()).toBe(503);
      expect(await events()).toBe(1);
      expect(await audits()).toBe(0);
      expect(await stored()).toEqual(before);
    });

    it("copies it before it deletes the account", async () => {
      const deleted = await deleteAccount();
      expect(deleted.status, await deleted.clone().text()).toBe(200);
      expect(await audits()).toBe(1);
      expect(await events()).toBe(0);
      expect(await stored()).toEqual({
        users: 0,
        sessions: 0,
        consents: 0,
        liveGrants: 0,
        tokens: 0,
      });
    });
  });

  describe("deleting an account with an event stored after the first copy", () => {
    const suffixes: string[] = [];

    afterAll(async () => {
      for (const suffix of suffixes) {
        await purgeTenantFixture(environment.databaseUrl, suffix);
      }
    });

    /** A user with one connection, whose approval is already in the ledger. */
    async function connectedUser() {
      const suffix = `oauth-late-${crypto.randomUUID().slice(0, 8)}`;
      suffixes.push(suffix);
      const fixture = await seedTenantFixture(environment.databaseUrl, suffix);
      const { userId, workspaceId } = fixture;
      const user = { cookie: sessionCookie(fixture), csrfToken: fixture.csrfToken };
      const client = await environment.registerClient({
        name: "Late Event Agent",
        network: "203.0.113.8",
      });
      let { refresh_token: token } = await connect(client, user);
      const { pool } = environment.services.database;
      return {
        userId,
        workspaceId,
        client,
        deleteAccount: () => deleteAccountOf(user),
        refresh: () => refresh(client, token),
        /** A refresh that hands out tokens and whose event is still waiting. */
        async refreshUnrecorded() {
          const response = await whileLedgerIsDown(() => refresh(client, token));
          expect(response.status, await response.clone().text()).toBe(200);
          token = ((await response.json()) as TokenPair).refresh_token;
        },
        async events() {
          const stored = await pool.query(
            "SELECT 1 FROM authfn_oauth_provider_events WHERE user_id = $1",
            [userId],
          );
          return stored.rows.length;
        },
        async ledger() {
          const written = await pool.query<{ row: unknown[] }>(
            `SELECT jsonb_build_array(event_type, workspace_id, metadata->'scopes') AS row
               FROM control_plane_audit_events
              WHERE user_id = $1
              ORDER BY occurred_at, event_type`,
            [userId],
          );
          return written.rows.map(({ row }) => row);
        },
      };
    }

    /** Runs `step` in place of the deletion of the user row, after the first copy. */
    async function atUserDeletion(
      step: (remove: () => Promise<number>) => Promise<number>,
      operation: () => Promise<Response>,
    ): Promise<Response> {
      const { adapter } = environment.services.database;
      const remove = adapter.deleteMany.bind(adapter);
      const spy = vi
        .spyOn(adapter, "deleteMany")
        .mockImplementation((query) =>
          query.model === "users" ? step(() => remove(query)) : remove(query),
        );
      try {
        return await operation();
      } finally {
        spy.mockRestore();
      }
    }

    const scopes = ["skills:read"];

    it("records it once, also when the deletion is repeated after an error", async () => {
      const user = await connectedUser();
      const { pool } = environment.services.database;
      const session = await pool.query<{ row: unknown }>(
        "SELECT to_jsonb(s) AS row FROM authfn_sessions s WHERE user_id = $1",
        [user.userId],
      );
      const failed = await atUserDeletion(async () => {
        await user.refreshUnrecorded();
        throw new Error("database unavailable");
      }, user.deleteAccount);
      expect(failed.status).toBe(500);
      expect(await user.events()).toBe(1);

      // The failed deletion ended the session, so the user signs in again.
      await pool.query(
        `INSERT INTO authfn_sessions
         SELECT * FROM jsonb_populate_record(NULL::authfn_sessions, $1)`,
        [session.rows[0]?.row],
      );
      const deleted = await atUserDeletion(async (remove) => {
        await user.refreshUnrecorded();
        return remove();
      }, user.deleteAccount);
      expect(deleted.status, await deleted.clone().text()).toBe(200);

      // The last row has its scopes, so nothing was erased before it was written.
      // Its user had left every workspace by then.
      expect(await user.ledger()).toEqual([
        ["oauth.consent.granted", user.workspaceId, scopes],
        ["oauth.refresh.rotated", user.workspaceId, scopes],
        ["oauth.refresh.rotated", null, scopes],
      ]);
      expect(await user.events()).toBe(0);
    });

    it("records it when the deletion reports an error although the user is gone", async () => {
      const user = await connectedUser();
      const failed = await atUserDeletion(async (remove) => {
        await user.refreshUnrecorded();
        await remove();
        throw new Error("connection lost");
      }, user.deleteAccount);
      expect(failed.status).toBe(500);
      expect((await user.deleteAccount()).status).toBe(401);
      expect(await user.ledger()).toEqual([
        ["oauth.consent.granted", user.workspaceId, scopes],
        ["oauth.refresh.rotated", null, scopes],
      ]);
      expect(await user.events()).toBe(0);
    });

    it("keeps it for a later copy when it cannot be recorded", async () => {
      const user = await connectedUser();
      let restore: (() => void) | undefined;
      const deleted = await atUserDeletion(async (remove) => {
        await user.refreshUnrecorded();
        // A disconnect that stopped before it revoked the tokens.
        await environment.services.database.pool.query(
          `INSERT INTO authfn_oauth_provider_events
             (id, kind, user_id, client_id, resource, witness_model, witness_id,
              witness_field, claim_id, occurred_at, committed_at, created_at)
           SELECT 'oev_' || id, 'oauth.consent.revoked', user_id, client_id, resource,
                  '', '', 'writer', id, now(), now(), now()
             FROM authfn_oauth_provider_grants WHERE user_id = $1`,
          [user.userId],
        );
        restore = takeLedgerDown();
        return remove();
      }, user.deleteAccount).finally(() => restore?.());
      expect(deleted.status, await deleted.clone().text()).toBe(200);
      expect(await user.events()).toBe(2);
      expect(await user.ledger()).toHaveLength(1);

      // Any OAuth request copies the events that are waiting.
      expect((await user.refresh()).status).toBe(400);
      expect(await user.events()).toBe(0);
      expect(await user.ledger()).toEqual([
        ["oauth.consent.granted", user.workspaceId, scopes],
        ["oauth.refresh.rotated", null, scopes],
        ["oauth.consent.revoked", null, null],
      ]);
    });

    it("records it when a refused refresh erases the deleted user first", async () => {
      const user = await connectedUser();
      const { adapter } = environment.services.database;
      const create = adapter.create.bind(adapter);
      const deleted = await atUserDeletion(async (remove) => {
        await user.refreshUnrecorded();
        let removed: number | undefined;
        const spy = vi.spyOn(adapter, "create").mockImplementation((async (
          query: Parameters<typeof create>[0],
        ) => {
          removed ??= await remove();
          return create(query);
        }) as typeof adapter.create);
        const refused = await user.refresh().finally(() => spy.mockRestore());
        expect(refused.status).toBe(400);
        expect(await user.events()).toBe(0);
        return removed ?? 0;
      }, user.deleteAccount);
      expect(deleted.status, await deleted.clone().text()).toBe(200);
      expect(await user.ledger()).toEqual([
        ["oauth.consent.granted", user.workspaceId, scopes],
        ["oauth.refresh.rotated", null, scopes],
      ]);
    });
  });

  it("ends a connection whose approval stopped before its code was stored", async () => {
    const client = await environment.registerClient({
      name: "Half-approved Agent",
      network: "203.0.113.7",
    });
    await environment.authorize(client, "skills:read");
    const { pool } = environment.services.database;
    for (const table of ["consents", "codes"]) {
      await pool.query(
        `DELETE FROM authfn_oauth_provider_${table} WHERE user_id = $1 AND client_id = $2`,
        [environment.fixture.userId, client.clientId],
      );
    }

    const { consentId } = await consentFor(client);
    expect((await revoke(consentId)).status).toBe(204);
    expect((await list()).map((entry) => entry.consentId)).not.toContain(consentId);
    expect(await liveGrants(client)).toBe(0);
  });

  it("dates a connection by the last token that was issued", async () => {
    const client = await environment.registerClient({
      name: "Failed Refresh Agent",
      network: "203.0.113.7",
    });
    const tokens = await connect(client);
    const issued = (await consentFor(client)).lastTokenIssuedAt;
    expect(issued).not.toBeNull();
    const grant = await verifyTestAccessToken(environment, tokens.access_token);
    // What a refresh leaves behind when it fails before it claims its token.
    const staged = await environment.services.database.pool.query(
      `INSERT INTO authfn_oauth_provider_tokens
         (id, token_hash, kind, grant_id, client_id, user_id, resource, scopes,
          expires_at, source_id, issuing_claim_id, created_at)
       SELECT id || '_staged', token_hash || '_staged', kind, grant_id, client_id,
              user_id, resource, scopes, expires_at, source_id, 'unclaimed',
              created_at + interval '1 minute'
         FROM authfn_oauth_provider_tokens
        WHERE grant_id = $1 AND kind = 'access'`,
      [grant?.grantId],
    );
    expect(staged.rowCount).toBe(1);
    expect((await consentFor(client)).lastTokenIssuedAt).toBe(issued);
  });

  it("revokes tokens minted by a refresh that races the revocation", async () => {
    const client = await environment.registerClient({ name: "In-flight Agent" });
    const tokens = await connect(client);
    const consent = await consentFor(client);

    const [rotated, revocation] = await Promise.all([
      refresh(client, tokens.refresh_token),
      revoke(consent.consentId),
    ]);
    expect(revocation.status).toBe(204);
    // Whichever side wins, nothing the client holds works afterwards.
    if (rotated.status === 200) {
      const minted = (await rotated.json()) as TokenPair;
      await expect(
        verifyTestAccessToken(environment, minted.access_token),
      ).resolves.toBeNull();
      expect((await refresh(client, minted.refresh_token)).status).toBe(400);
    } else {
      expect(rotated.status).toBe(400);
    }
    expect(await liveGrants(client)).toBe(0);
  });

  it("completes a consent revoke racing the client's own RFC 7009 revoke", async () => {
    const client = await environment.registerClient({ name: "Self-revoking Agent" });
    const tokens = await connect(client);
    const consent = await consentFor(client);

    const [clientRevocation, consentRevocation] = await Promise.all([
      environment.app.fetch(
        new Request(
          `${OAUTH_ISSUER}/auth/oauth/revoke`,
          oauthForm({
            client_id: client.clientId,
            token: tokens.refresh_token,
            token_type_hint: "refresh_token",
          }),
        ),
      ),
      revoke(consent.consentId),
    ]);
    expect(clientRevocation.status).toBe(200);
    expect(consentRevocation.status).toBe(204);
    expect(await liveGrants(client)).toBe(0);
    expect(await revocationAudits(consent.consentId)).toHaveLength(1);
  });
});
