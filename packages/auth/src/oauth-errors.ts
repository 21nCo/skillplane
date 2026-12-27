import { AuthFnError } from "authfn";

export class OAuthError extends Error {
  constructor(
    readonly code: string,
    readonly description: string,
    readonly status = 400,
    readonly retryAfterSeconds?: number,
  ) {
    super(description);
    this.name = "OAuthError";
  }
}

export function noStoreHeaders(extra?: HeadersInit): Headers {
  const headers = new Headers(extra);
  headers.set("cache-control", "no-store");
  headers.set("pragma", "no-cache");
  headers.set("x-content-type-options", "nosniff");
  return headers;
}

export function oauthJson(body: object, status = 200, extra?: HeadersInit): Response {
  const headers = noStoreHeaders(extra);
  headers.set("content-type", "application/json");
  return new Response(JSON.stringify(body), { status, headers });
}

function fromAuthFnError(error: AuthFnError): OAuthError {
  switch (error.code) {
    case "AUTHFN_CSRF_INVALID":
      return new OAuthError(
        "access_denied",
        "The consent request could not be verified",
        403,
      );
    case "AUTHFN_UNAUTHENTICATED":
    case "AUTHFN_SESSION_EXPIRED":
    case "AUTHFN_SESSION_REVOKED":
      return new OAuthError("access_denied", "A current user session is required", 401);
    case "AUTHFN_RATE_LIMITED":
      return new OAuthError(
        "temporarily_unavailable",
        "The authorization request is temporarily rate limited",
        429,
      );
    default:
      return new OAuthError(
        "invalid_request",
        "The authorization request is invalid",
        // A body over AuthFn's size (413) or time (408) limit.
        error.status === 413 || error.status === 408 ? error.status : 400,
      );
  }
}

export function oauthErrorResponse(error: unknown): Response {
  const mapped = error instanceof AuthFnError ? fromAuthFnError(error) : error;
  const safe =
    mapped instanceof OAuthError
      ? mapped
      : new OAuthError(
          "server_error",
          "The authorization server could not complete the request",
          500,
        );
  return oauthJson(
    { error: safe.code, error_description: safe.description },
    safe.status,
    safe.retryAfterSeconds === undefined
      ? undefined
      : { "retry-after": String(safe.retryAfterSeconds) },
  );
}
