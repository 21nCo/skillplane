import { api, runtimeBindings } from "$lib/server/api.js";
import { withBrowserSecurityHeaders } from "$lib/server/security-headers.js";
import { appVersionPath } from "@skillplane/api";
import type { Handle } from "@sveltejs/kit";

export const handle: Handle = async ({ event, resolve }) => {
  const pathname = event.url.pathname;
  const method = event.request.method;
  if (
    (pathname === appVersionPath && (method === "GET" || method === "HEAD")) ||
    pathname.startsWith("/auth/") ||
    pathname.startsWith("/datafn/") ||
    pathname.startsWith("/.well-known/")
  ) {
    return api.fetch(event.request, runtimeBindings(event.platform));
  }

  return withBrowserSecurityHeaders(await resolve(event));
};
