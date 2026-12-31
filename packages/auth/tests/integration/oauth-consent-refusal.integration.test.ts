import { Client, type QueryResult } from "pg";
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import { AUTH_CSRF_HEADER } from "../../src/index.js";
import {
  cookieHeader,
  createAuthTestEnvironment,
  csrfFromCookieHeader,
  type AuthTestEnvironment,
} from "../support/auth-test-environment.js";

const redirectUri = "https://agent.example.test/callback";

interface ConsentRequest {
  readonly token: string;
  readonly id: string;
}

type RunQuery = (...args: unknown[]) => Promise<QueryResult> | undefined;
type Fault = (sql: string, run: () => Promise<QueryResult>) => Promise<QueryResult>;

/** Puts `fault` between the server and Postgres for every statement. */
function interceptQueries(fault: Fault): void {
  const query = Client.prototype.query as unknown as RunQuery;
  vi.spyOn(Client.prototype, "query").mockImplementation(function (
    this: Client,
    ...args: unknown[]
  ) {
    const [statement] = args;
    const sql =
      typeof statement === "string" ? statement : (statement as { text: string }).text;
    const callback = args.at(-1);
    const run = (values: unknown[]) =>
      fault(sql, async () => (await query.apply(this, values)) as QueryResult);
    if (typeof callback !== "function") return run(args);
    // The pool's own `query` passes a callback instead of taking a promise.
    run(args.slice(0, -1)).then(
      (result) => callback(undefined, result),
      (error: unknown) => callback(error),
    );
    return undefined;
  } as never);
}

const writesAudit = (sql: string) =>
  sql.includes("INSERT INTO control_plane_audit_events");

describe("A refused consent request", () => {
  let environment: AuthTestEnvironment;
  let headers: Record<string, string>;
  let clientId: string;
  let emitFails = false;
  let consent: ConsentRequest;

  beforeAll(async () => {
    environment = await createAuthTestEnvironment({
      emit: () =>
        emitFails
          ? Promise.reject(new Error("observability unavailable"))
          : Promise.resolve(),
    });
    const identity = { email: environment.email, purpose: "sign-up" };
    await environment.request("/auth/otp/send", {
      body: { ...identity, metadata: { turnstileToken: "turnstile-pass" } },
    });
    const verified = await environment.request("/auth/otp/verify", {
      body: { ...identity, code: "123456" },
    });
    expect(verified.status, await verified.clone().text()).toBe(200);
    const cookie = cookieHeader(verified);
    headers = { cookie, [AUTH_CSRF_HEADER]: csrfFromCookieHeader(cookie) };
    const registered = await environment.request("/auth/oauth/register", {
      body: {
        client_name: "Refused Agent",
        redirect_uris: [redirectUri],
        grant_types: ["authorization_code", "refresh_token"],
        response_types: ["code"],
        token_endpoint_auth_method: "none",
      },
    });
    expect(registered.status, await registered.clone().text()).toBe(201);
    clientId = ((await registered.json()) as { client_id: string }).client_id;
  });

  beforeEach(async () => {
    consent = await openConsent();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    emitFails = false;
  });

  afterAll(async () => {
    for (const statement of [
      "DELETE FROM control_plane_audit_events WHERE resource_id = $1",
      "DELETE FROM oauth_consent_requests WHERE params->>'client_id' = $1",
      "DELETE FROM authfn_oauth_provider_clients WHERE id = $1",
    ]) {
      await environment.pool.query(statement, [clientId]);
    }
    await environment.close();
  });

  async function openConsent(): Promise<ConsentRequest> {
    const query = new URLSearchParams({
      response_type: "code",
      client_id: clientId,
      redirect_uri: redirectUri,
      resource: "https://mcp.skillplane.dev/mcp",
      scope: "skills:read",
      state: "client-state",
      code_challenge: "c".repeat(43),
      code_challenge_method: "S256",
    });
    const response = await environment.request(
      `/auth/oauth/authorize?${query.toString()}`,
      { method: "GET", headers },
    );
    expect(response.status, await response.clone().text()).toBe(302);
    const location = new URL(response.headers.get("location") ?? "");
    const stored = await environment.pool.query<{ readonly id: string }>(
      `SELECT id FROM oauth_consent_requests
        WHERE params->>'client_id' = $1
        ORDER BY created_at DESC LIMIT 1`,
      [clientId],
    );
    return {
      token: location.searchParams.get("request") ?? "",
      id: stored.rows[0]?.id ?? "",
    };
  }

  const answer = (approved: boolean) =>
    environment.request("/auth/oauth/consent", {
      headers,
      body: { request: consent.token, approved },
    });

  async function isAnswered(): Promise<boolean> {
    const { rows } = await environment.pool.query<{ readonly answered: boolean }>(
      `SELECT consumed_at IS NOT NULL AS answered
         FROM oauth_consent_requests WHERE id = $1`,
      [consent.id],
    );
    expect(rows).toHaveLength(1);
    return rows[0]?.answered ?? false;
  }

  async function refusalRows(): Promise<number> {
    const { rows } = await environment.pool.query(
      "SELECT 1 FROM control_plane_audit_events WHERE id = $1",
      [`audit:${consent.id}`],
    );
    return rows.length;
  }

  it("stays open without a row when the database goes away at the audit write", async () => {
    let down = false;
    interceptQueries((sql, run) => {
      down ||= writesAudit(sql);
      return down ? Promise.reject(new Error("connection lost")) : run();
    });
    expect((await answer(false)).status).toBe(500);
    expect(down).toBe(true);
    vi.restoreAllMocks();

    expect(await isAnswered()).toBe(false);
    expect(await refusalRows()).toBe(0);
    expect((await answer(false)).status).toBe(200);
    expect(await refusalRows()).toBe(1);
  });

  it("stays answered with one row when its commit is reported as failed", async () => {
    let inTransaction = false;
    let lost = false;
    const undone: string[] = [];
    interceptQueries(async (sql, run) => {
      if (lost && /^ROLLBACK|oauth_consent_requests/.test(sql)) undone.push(sql);
      const result = await run();
      if (sql === "BEGIN") inTransaction = true;
      // Outside a transaction the insert commits itself.
      if (sql === "COMMIT" || (writesAudit(sql) && !inTransaction)) {
        lost = true;
        throw new Error("commit result unknown");
      }
      return result;
    });
    expect((await answer(false)).status).toBe(500);
    expect(lost).toBe(true);
    // Nothing is undone or opened again when the result is unknown.
    expect(undone).toEqual([]);
    vi.restoreAllMocks();

    expect(await isAnswered()).toBe(true);
    expect(await refusalRows()).toBe(1);
    expect((await answer(true)).status).toBe(400);
    expect(await refusalRows()).toBe(1);
  });

  it("gives one answer and one row to two refusals at the same moment", async () => {
    const { router } = environment.server.authfn;
    const handle = router.handle.bind(router);
    let asked = 0;
    let release = (): void => undefined;
    const released = new Promise<void>((resolve) => {
      release = resolve;
    });
    vi.spyOn(router, "handle").mockImplementation(async (incoming) => {
      const response = await handle(incoming);
      if (new URL(incoming.url).pathname === "/auth/oauth/authorize") {
        asked += 1;
        if (asked === 2) release();
        await released;
      }
      return response;
    });
    // A refusal answered before both have asked the provider frees the other one.
    const refuse = () => answer(false).finally(release);
    const responses = await Promise.all([refuse(), refuse()]);

    expect(asked).toBe(2);
    expect(responses.map((response) => response.status).sort()).toEqual([200, 400]);
    expect(await refusalRows()).toBe(1);
  });

  it("keeps its answer when the event cannot be reported", async () => {
    const report = vi.spyOn(console, "error").mockImplementation(() => undefined);
    emitFails = true;
    expect((await answer(false)).status).toBe(200);
    expect(report).toHaveBeenCalledWith(
      expect.stringContaining("oauth.consent.denied.emit_failed"),
    );
    expect(await isAnswered()).toBe(true);
    expect(await refusalRows()).toBe(1);
  });

  it("is answered only with its row when an earlier refusal already left one", async () => {
    expect((await answer(false)).status).toBe(200);
    // Before the row and the claim shared a transaction, this state could occur.
    await environment.pool.query(
      "UPDATE oauth_consent_requests SET consumed_at = NULL WHERE id = $1",
      [consent.id],
    );
    const answeredAtWrite: boolean[] = [];
    interceptQueries(async (sql, run) => {
      // Reads on another connection, so it sees only what is committed.
      if (writesAudit(sql)) answeredAtWrite.push(await isAnswered());
      return run();
    });
    expect((await answer(false)).status).toBe(200);
    vi.restoreAllMocks();

    expect(answeredAtWrite).toEqual([false]);
    expect(await isAnswered()).toBe(true);
    expect(await refusalRows()).toBe(1);
  });
});
