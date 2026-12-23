import { env } from "$env/dynamic/public";
import { api, runtimeBindings } from "$lib/server/api.js";
import {
  decodePath,
  isSignedOutPage,
  withBrowserSecurityHeaders,
  withNoindex,
} from "$lib/server/security-headers.js";
import { appVersionPath } from "@skillplane/api";
import type { Handle } from "@sveltejs/kit";

export const handle: Handle = async ({ event, resolve }) => {
  const pathname = event.url.pathname;
  const method = event.request.method;
  if (
    (pathname === appVersionPath && (method === "GET" || method === "HEAD")) ||
    pathname.startsWith("/auth/") ||
    pathname.startsWith("/datafn/") ||
    pathname.startsWith("/.well-known/") ||
    pathname === "/github/setup"
  ) {
    return api.fetch(
      event.request,
      runtimeBindings(event.platform),
      event.platform?.ctx,
    );
  }

  const signedOut = isSignedOutPage(pathname);
  // These pages set trailingSlash to "ignore": SvelteKit's own redirect skips this hook.
  // A malformed path matches no route, so SvelteKit answers it with a 400 instead.
  const redirectsSlash =
    signedOut &&
    pathname.endsWith("/") &&
    decodePath(pathname) !== undefined &&
    !event.isDataRequest;
  const source = redirectsSlash
    ? new Response(null, {
        status: 308,
        headers: { location: pathname.slice(0, -1) + event.url.search },
      })
    : await resolve(event);
  const response = withBrowserSecurityHeaders(source, {
    projectKey: env.PUBLIC_POSTHOG_KEY,
    host: env.PUBLIC_POSTHOG_HOST,
  });
  if (event.url.searchParams.has("entry_from")) {
    // Request logs keep the Referer header, so it must not repeat this address.
    response.headers.set("referrer-policy", "strict-origin");
  }
  return signedOut ? withNoindex(response) : response;
};
