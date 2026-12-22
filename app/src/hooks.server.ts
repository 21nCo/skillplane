import { env } from "$env/dynamic/public";
import { api, runtimeBindings } from "$lib/server/api.js";
import {
  withBrowserSecurityHeaders,
  withSignedOutNoindex,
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

  const response = withBrowserSecurityHeaders(await resolve(event), {
    projectKey: env.PUBLIC_POSTHOG_KEY,
    host: env.PUBLIC_POSTHOG_HOST,
  });
  return withSignedOutNoindex(response, pathname);
};
