import type { AuthFnPlugin, AuthFnPluginRuntimeContext } from "authfn";
import { assertValidCsrf, requireCookieSession } from "authfn/core/sessions";
import { createAuthFnRouteMeta } from "authfn/http/router";
import { randomBytes } from "node:crypto";
import type { Pool, PoolClient } from "pg";
import { writeOAuthAudit } from "./oauth-audit.js";
import { OAuthError, oauthErrorResponse, oauthJson } from "./oauth-errors.js";
import {
  clientDisplayName,
  isOAuthScope,
  keyedHash,
  OAUTH_SCOPE_DESCRIPTIONS,
  OAUTH_SCOPES,
  oauthRequestId,
  type OAuthRuntime,
} from "./oauth-runtime.js";
import { AUTH_CSRF_HEADER } from "./session.js";

const CONSENT_REQUEST_TTL_MS = 10 * 60 * 1_000;

/** The authorization request the provider validated, as its decision route takes it. */
interface ConsentParams {
  readonly response_type: string;
  readonly client_id: string;
  readonly redirect_uri: string;
  readonly scope: string;
  readonly state?: string;
  readonly code_challenge: string;
  readonly code_challenge_method: string;
  readonly resource: string;
}

interface ConsentRequestRow {
  readonly id: string;
  readonly params: ConsentParams;
}

/** Records the user's decision with the provider's own authorization route. */
export type AuthorizeDecision = (request: Request) => Promise<Response>;

/**
 * Keeps an authorization request the provider has just validated and sends the
 * browser to Skillplane's consent page, through sign-in when there is no session.
 * The provider accepts a wildcard host as a literal name; Skillplane refuses to
 * ask for consent to one, so no code is ever sent there.
 */
export async function beginConsent(
  runtime: OAuthRuntime,
  request: Request,
  userId?: string,
): Promise<Response> {
  const query = new URL(request.url).searchParams;
  const state = query.get("state");
  const params: ConsentParams = {
    response_type: query.get("response_type") ?? "",
    client_id: query.get("client_id") ?? "",
    redirect_uri: query.get("redirect_uri") ?? "",
    // A request without a scope asks for all of them.
    scope: [...new Set(query.get("scope")?.split(" ") ?? OAUTH_SCOPES)].join(" "),
    ...(state === null ? {} : { state }),
    code_challenge: query.get("code_challenge") ?? "",
    code_challenge_method: query.get("code_challenge_method") ?? "",
    resource: query.get("resource") ?? "",
  };
  if (new URL(params.redirect_uri).hostname.includes("*")) {
    return oauthErrorResponse(
      new OAuthError("invalid_request", "redirect_uri must not use a wildcard host"),
    );
  }
  const token = randomBytes(32).toString("base64url");
  const createdAt = runtime.now();
  await runtime.pool.query(
    `INSERT INTO oauth_consent_requests
       (id, request_hash, params, user_id, expires_at, created_at)
     VALUES ($1, $2, $3, $4, $5, $6)`,
    [
      `oar_${randomBytes(18).toString("base64url")}`,
      keyedHash(token, runtime.tokenPepper),
      JSON.stringify(params),
      userId ?? null,
      new Date(createdAt.getTime() + CONSENT_REQUEST_TTL_MS),
      createdAt,
    ],
  );
  const consentPath = `/oauth/consent?request=${token}`;
  const target = userId
    ? consentPath
    : `/sign-in?next=${encodeURIComponent(consentPath)}`;
  return new Response(null, {
    status: 302,
    headers: {
      location: new URL(target, runtime.issuer).toString(),
      "cache-control": "no-store",
    },
  });
}

function unusableRequest(): OAuthError {
  return new OAuthError(
    "invalid_request",
    "The authorization request expired or was already used",
  );
}

/** Reads a pending request and binds it to the first user who opens it. */
async function openConsentRequest(
  runtime: OAuthRuntime,
  token: string,
  userId: string,
): Promise<ConsentParams> {
  const result = await runtime.pool.query<ConsentRequestRow>(
    `UPDATE oauth_consent_requests
        SET user_id = $2
      WHERE request_hash = $1 AND consumed_at IS NULL AND expires_at > $3
        AND (user_id IS NULL OR user_id = $2)
      RETURNING id, params`,
    [keyedHash(token, runtime.tokenPepper), userId, runtime.now()],
  );
  const row = result.rows[0];
  if (!row) throw unusableRequest();
  return row.params;
}

/** Uses up a pending request, so one request yields at most one decision. */
async function claimConsentRequest(
  database: Pool | PoolClient,
  runtime: OAuthRuntime,
  token: string,
  userId: string,
  decidedAt: Date,
): Promise<ConsentRequestRow> {
  const claimed = await database.query<ConsentRequestRow>(
    `UPDATE oauth_consent_requests
        SET consumed_at = $3, user_id = $2
      WHERE request_hash = $1 AND consumed_at IS NULL AND expires_at > $3
        AND (user_id IS NULL OR user_id = $2)
      RETURNING id, params`,
    [keyedHash(token, runtime.tokenPepper), userId, decidedAt],
  );
  const row = claimed.rows[0];
  if (!row) throw unusableRequest();
  return row;
}

function maskedEmail(email: string | null): string {
  const separator = email?.lastIndexOf("@") ?? -1;
  if (!email || separator <= 0 || separator === email.length - 1) {
    return "Signed-in Skillplane account";
  }
  const local = email.slice(0, separator);
  const visible = local.slice(0, Math.min(2, local.length));
  const hidden = "•".repeat(Math.max(3, Math.min(6, local.length - visible.length)));
  return `${visible}${hidden}@${email.slice(separator + 1)}`;
}

async function consentDetails(
  runtime: OAuthRuntime,
  authfn: AuthFnPluginRuntimeContext,
  request: Request,
): Promise<Response> {
  const session = await requireCookieSession(authfn.config, request);
  const token = new URL(request.url).searchParams.get("request");
  if (!token) throw new OAuthError("invalid_request", "request is required");
  const params = await openConsentRequest(runtime, token, session.user.id);
  const [client, identity, workspaces] = await Promise.all([
    runtime.pool.query<{ readonly name: string | null }>(
      `SELECT name FROM authfn_oauth_provider_clients WHERE id = $1
       UNION ALL
       SELECT name FROM authfn_oauth_provider_document_clients WHERE id = $1`,
      [params.client_id],
    ),
    runtime.pool.query<{ readonly primary_email: string | null }>(
      `SELECT primary_email FROM authfn_users WHERE id = $1`,
      [session.user.id],
    ),
    runtime.pool.query<{ readonly id: string; readonly name: string }>(
      `SELECT w.id, w.name
         FROM workspace_memberships m
         JOIN workspaces w ON w.id = m.workspace_id
        WHERE m.user_id = $1
        ORDER BY CASE w.kind WHEN 'personal' THEN 0 ELSE 1 END, w.name, w.id`,
      [session.user.id],
    ),
  ]);
  const scopes = params.scope.split(" ").filter(isOAuthScope);
  const redirect = new URL(params.redirect_uri);
  return oauthJson({
    client: {
      id: params.client_id,
      name: clientDisplayName(params.client_id, client.rows[0]?.name ?? null),
    },
    resource: params.resource,
    scopes,
    permissions: scopes.map((scope) => ({
      scope,
      description: OAUTH_SCOPE_DESCRIPTIONS[scope],
    })),
    identity: { label: maskedEmail(identity.rows[0]?.primary_email ?? null) },
    workspaceAccess: {
      mode: "all-current-memberships",
      workspaces: workspaces.rows,
    },
    redirect: {
      uri: params.redirect_uri,
      host: redirect.host,
      loopback:
        redirect.protocol === "http:" &&
        ["localhost", "127.0.0.1", "[::1]"].includes(redirect.hostname),
    },
  });
}

function decisionRequest(
  runtime: OAuthRuntime,
  request: Request,
  params: ConsentParams,
  approved: boolean,
): Request {
  const headers = new Headers({ "content-type": "application/json" });
  for (const name of ["cookie", AUTH_CSRF_HEADER, "x-request-id", "cf-connecting-ip"]) {
    const value = request.headers.get(name);
    if (value !== null) headers.set(name, value);
  }
  return new Request(new URL("/auth/oauth/authorize", runtime.issuer), {
    method: "POST",
    headers,
    body: JSON.stringify({ ...params, decision: approved ? "approve" : "deny" }),
  });
}

async function decidedRedirect(response: Response): Promise<string> {
  const body = (await response.json().catch(() => null)) as {
    readonly data?: { readonly redirectTo?: unknown };
    readonly error?: unknown;
    readonly error_description?: unknown;
  } | null;
  if (response.ok && typeof body?.data?.redirectTo === "string") {
    return body.data.redirectTo;
  }
  if (typeof body?.error === "string" && typeof body.error_description === "string") {
    throw new OAuthError(body.error, body.error_description, response.status);
  }
  throw new Error("The authorization decision could not be recorded");
}

/**
 * Claims a refused request and writes its audit row in one transaction. When the
 * commit fails its result is unknown, so nothing opens the request again: it is
 * open exactly when the row was not stored.
 */
async function recordRefusal(
  runtime: OAuthRuntime,
  request: Request,
  token: string,
  userId: string,
): Promise<void> {
  const decidedAt = runtime.now();
  const requestId = oauthRequestId(request);
  const client = await runtime.pool.connect();
  let broken = false;
  let emit: () => Promise<void>;
  try {
    await client.query("BEGIN");
    const { id, params } = await claimConsentRequest(
      client,
      runtime,
      token,
      userId,
      decidedAt,
    );
    // The provider records no event for a refusal, so write it here.
    emit = await writeOAuthAudit(
      runtime,
      {
        id: `audit:${id}`,
        eventType: "oauth.consent.denied",
        action: "oauth.consent",
        outcome: "denied",
        userId,
        clientId: params.client_id,
        requestId,
        occurredAt: decidedAt,
        metadata: { resource: params.resource, scopes: params.scope.split(" ") },
      },
      client,
    );
    await client.query("COMMIT");
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {
      broken = true;
    });
    throw error;
  } finally {
    client.release(broken);
  }
  try {
    await emit();
  } catch {
    // The refusal is stored, so a failed report does not change the answer.
    console.error(
      JSON.stringify({
        component: "auth",
        event: "oauth.consent.denied.emit_failed",
        requestId,
        actorId: userId,
      }),
    );
  }
}

async function decideConsent(
  runtime: OAuthRuntime,
  authfn: AuthFnPluginRuntimeContext,
  authorize: AuthorizeDecision,
  request: Request,
): Promise<Response> {
  const body = (await request
    .clone()
    .json()
    .catch(() => null)) as {
    readonly approved?: unknown;
    readonly request?: unknown;
  } | null;
  const approved = body?.approved;
  if (typeof approved !== "boolean") {
    throw new OAuthError("invalid_request", "approved must be a boolean");
  }
  const session = await requireCookieSession(authfn.config, request);
  assertValidCsrf(request, session);
  if (typeof body?.request !== "string") {
    throw new OAuthError("invalid_request", "request is required");
  }
  const userId = session.user.id;
  if (!approved) {
    // A refusal stores nothing at the provider, so ask it before the claim. When
    // it fails, the user can still answer the request.
    const params = await openConsentRequest(runtime, body.request, userId);
    const redirectTo = await decidedRedirect(
      await authorize(decisionRequest(runtime, request, params, false)),
    );
    await recordRefusal(runtime, request, body.request, userId);
    return oauthJson({ redirectTo });
  }
  // The provider stores an approval, so claim the request before asking it.
  const { id, params } = await claimConsentRequest(
    runtime.pool,
    runtime,
    body.request,
    userId,
    runtime.now(),
  );
  let undecided = false;
  try {
    const response = await authorize(decisionRequest(runtime, request, params, true));
    undecided = response.status >= 400 && response.status < 500;
    return oauthJson({ redirectTo: await decidedRedirect(response) });
  } catch (error) {
    // When nothing was decided, the user can answer the same request again. An
    // approval that ended in a server error may be stored, so it stays used.
    if (undecided) {
      await runtime.pool.query(
        "UPDATE oauth_consent_requests SET consumed_at = NULL WHERE id = $1",
        [id],
      );
    }
    throw error;
  }
}

/** The two JSON routes behind Skillplane's consent page. */
export function createOAuthConsentPlugin(
  runtime: OAuthRuntime,
  authorize: AuthorizeDecision,
): AuthFnPlugin & { readonly name: "skillplaneOAuthConsent" } {
  const answer = async (operation: () => Promise<Response>): Promise<Response> => {
    try {
      return await operation();
    } catch (error) {
      return oauthErrorResponse(error);
    }
  };
  return {
    name: "skillplaneOAuthConsent",
    routes: (authfn) => [
      {
        method: "GET",
        path: "/oauth/consent",
        meta:
          createAuthFnRouteMeta(
            "oauthConsentDetails",
            "Read the current OAuth consent request",
            { mode: "cookie-session" },
          ) ?? {},
        handler: (request) => answer(() => consentDetails(runtime, authfn, request)),
      },
      {
        method: "POST",
        path: "/oauth/consent",
        meta:
          createAuthFnRouteMeta(
            "oauthConsentDecision",
            "Approve or deny an OAuth consent request",
            { mode: "cookie-session", csrf: true },
          ) ?? {},
        handler: (request) =>
          answer(() => decideConsent(runtime, authfn, authorize, request)),
      },
    ],
  };
}
