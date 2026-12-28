import {
  OAUTH_AUTHORIZE_PATH as AUTHORIZE,
  OAUTH_REVOCATION_PATH as REVOKE,
  OAUTH_TOKEN_PATH as TOKEN,
} from "@authfn/oauth-provider";
import { createAtomicPostgresRateLimiter } from "@skillplane/db";
import type { AuthFnServer } from "authfn";
import { hashSecret } from "authfn/core/sessions";
import { assertAuthRequestBodyLimit } from "authfn/http/body-limit";
import { copyOAuthLifecycleEventsSafely } from "./oauth-audit.js";
import { OAuthError, oauthErrorResponse } from "./oauth-errors.js";
import { oauthRequestId, type OAuthRuntime } from "./oauth-runtime.js";

/** A connection ends this long after the user approved it, however often it is refreshed. */
export const CONNECTION_LIFETIME_MS = 30 * 24 * 60 * 60 * 1_000;

// AuthFn's router reports routes without its `/auth` base path.
const CONSENT = "/oauth/consent";

const RATE_LIMITS: Readonly<Record<string, { bucket: string; label: string }>> = {
  [`GET ${AUTHORIZE}`]: { bucket: "oauth-authorize", label: "Authorization" },
  [`POST ${TOKEN}`]: { bucket: "oauth-token-request", label: "Token" },
  [`POST ${REVOKE}`]: { bucket: "oauth-revoke-request", label: "Revocation" },
};

/** Requests that can store a lifecycle event. */
const RECORDS_EVENTS = new Set([`POST ${CONSENT}`, `POST ${TOKEN}`, `POST ${REVOKE}`]);

export function clientNetwork(request: Request): string | null {
  return request.headers.get("cf-connecting-ip");
}

async function enforceRateLimit(
  runtime: OAuthRuntime,
  request: Request,
  route: string,
): Promise<void> {
  const limit = RATE_LIMITS[route];
  if (!limit) return;
  const decision = await createAtomicPostgresRateLimiter(
    runtime.pool,
    60,
    60,
  )(`${limit.bucket}:${clientNetwork(request) ?? "unknown"}`, runtime.now());
  if (!decision.allowed) {
    throw new OAuthError(
      "temporarily_unavailable",
      `${limit.label} requests are temporarily rate limited`,
      429,
      decision.retryAfterSeconds,
    );
  }
}

/**
 * Refuses to refresh a connection older than `CONNECTION_LIFETIME_MS`. The
 * provider gives every rotated refresh token a new 30 days, so the end of the
 * connection is measured from its grant. A refresh token that was already used
 * still reaches the provider, which revokes the grant as reuse.
 */
async function enforceConnectionLifetime(
  runtime: OAuthRuntime,
  form: URLSearchParams,
): Promise<void> {
  const token = form.get("refresh_token");
  if (form.get("grant_type") !== "refresh_token" || !token) return;
  const ended = await runtime.pool.query(
    `SELECT 1
       FROM authfn_oauth_provider_tokens t
       JOIN authfn_oauth_provider_grants g ON g.id = t.grant_id
      WHERE t.token_hash = $1 AND t.kind = 'refresh' AND t.rotated_at IS NULL
        AND g.created_at <= $2`,
    [hashSecret(token), new Date(runtime.now().getTime() - CONNECTION_LIFETIME_MS)],
  );
  if (ended.rows.length > 0) {
    throw new OAuthError("invalid_grant", "The connection has expired; sign in again");
  }
}

/**
 * Applies Skillplane's own rules around the provider's routes, then copies the
 * lifecycle events the request stored into the audit ledger. The rules follow the
 * route AuthFn's router matches, so another spelling of a path cannot skip them.
 */
export async function handleOAuthRequest(
  runtime: OAuthRuntime,
  request: Request,
  router: Pick<AuthFnServer["router"], "match">,
  next: (request: Request) => Promise<Response>,
): Promise<Response> {
  const matched = router.match(request.method, new URL(request.url).pathname)?.route;
  const route = matched ? `${matched.method} ${matched.path}` : "";
  // Approval goes through the consent page, which binds each decision to one
  // stored request and records refusals. Only that page reaches this route.
  if (route === `POST ${AUTHORIZE}`) {
    return oauthErrorResponse(
      new OAuthError("invalid_request", "Decide on the consent page", 405),
    );
  }
  try {
    await enforceRateLimit(runtime, request, route);
    if (route === `POST ${TOKEN}`) {
      // The router limits the body too, but only after this rule has read it.
      await assertAuthRequestBodyLimit(request);
      await enforceConnectionLifetime(
        runtime,
        new URLSearchParams(await request.clone().text()),
      );
    }
  } catch (error) {
    return oauthErrorResponse(error);
  }
  const response = await next(request);
  if (RECORDS_EVENTS.has(route)) {
    await copyOAuthLifecycleEventsSafely(runtime, oauthRequestId(request));
  }
  return response;
}
