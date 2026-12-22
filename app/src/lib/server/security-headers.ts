import { postHogConnectOrigins } from "$lib/analytics/posthog-origin.mjs";

interface BrowserAnalyticsConfig {
  readonly projectKey: string | undefined;
  readonly host: string | undefined;
}

function allowPostHogOrigin(headers: Headers, analytics: BrowserAnalyticsConfig): void {
  const policy = headers.get("content-security-policy");
  if (!policy || policy.includes(",")) return;

  const directives = policy.split(";");
  const index = directives.findIndex((directive) =>
    /^\s*connect-src(?:\s|$)/iu.test(directive),
  );
  const connect = directives[index];
  if (!connect) return;
  const sources = connect.trim().split(/\s+/u).slice(1);
  if (
    sources.length === 0 ||
    sources.some((source) => source.toLowerCase() === "'none'")
  ) {
    return;
  }

  let origins: readonly string[];
  try {
    origins = postHogConnectOrigins(analytics.host);
  } catch {
    // A bad local analytics setting must leave the app and its policy usable.
    return;
  }
  directives[index] = `${connect.trimEnd()} ${origins.join(" ")}`;
  headers.set("content-security-policy", directives.join(";"));
}

export function withBrowserSecurityHeaders(
  source: Response,
  analytics?: BrowserAnalyticsConfig,
): Response {
  // Responses returned through a Cloudflare service binding have immutable
  // headers. Clone the response before SvelteKit adds browser policy headers.
  const response = new Response(source.body, source);
  response.headers.set("referrer-policy", "strict-origin-when-cross-origin");
  response.headers.set("x-content-type-options", "nosniff");
  response.headers.set("x-frame-options", "DENY");
  response.headers.set(
    "permissions-policy",
    "camera=(), microphone=(), geolocation=(), payment=()",
  );
  if (
    analytics?.projectKey?.trim() &&
    response.headers.get("content-type")?.startsWith("text/html")
  ) {
    allowPostHogOrigin(response.headers, analytics);
  }
  return response;
}

const signedOutPath = /^\/(?:(?:sign-in|verify|oauth\/consent)\/?$|invitations\/)/u;

/** SvelteKit matches routes on the decoded path but leaves event.url encoded. */
function decodedPath(pathname: string): string {
  try {
    return decodeURI(pathname);
  } catch {
    return pathname;
  }
}

/** Asks search engines not to index the signed-out pages; other paths are left alone. */
export function withSignedOutNoindex(response: Response, pathname: string): Response {
  if (signedOutPath.test(decodedPath(pathname))) {
    response.headers.set("x-robots-tag", "noindex");
    // SvelteKit answers a matching etag with a 304 that drops this header.
    response.headers.delete("etag");
  }
  return response;
}
