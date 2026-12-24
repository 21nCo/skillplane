import {
  AUTHORIZATION_SERVER_METADATA_PATH,
  metadataResponse,
  noStoreHeaders,
  protectedResourceMetadata,
} from "@skillplane/auth";
import type { Context, Hono } from "hono";
import type { ApiEnvironment } from "../context.js";
import { failure } from "../envelopes.js";

function unavailable(context: Context<ApiEnvironment>): Response {
  return context.json(
    failure(context, "SERVICE_UNAVAILABLE", "OAuth discovery is unavailable"),
    503,
    { "cache-control": "no-store" },
  );
}

export interface OAuthMetadataFallback {
  readonly issuer: string;
  readonly resource: string;
}

export function registerOAuthMetadataRoutes(
  app: Hono<ApiEnvironment>,
  fallback?: OAuthMetadataFallback,
): void {
  // Clients look for this document at the issuer root; AuthFn serves it under
  // its own base path.
  app.get("/.well-known/oauth-authorization-server", async (context) => {
    const auth = context.get("services")?.auth;
    if (!auth) return unavailable(context);
    const response = await auth.handle(
      new Request(new URL(AUTHORIZATION_SERVER_METADATA_PATH, auth.oauth.issuer)),
    );
    if (!response.ok) return unavailable(context);
    const headers = noStoreHeaders(response.headers);
    headers.set("access-control-allow-origin", "*");
    return new Response(response.body, { status: 200, headers });
  });

  const protectedResource = (context: Context<ApiEnvironment>) => {
    const services = context.get("services");
    const runtime = services?.auth.oauth ?? fallback;
    return runtime
      ? metadataResponse(protectedResourceMetadata(runtime))
      : unavailable(context);
  };
  app.get("/.well-known/oauth-protected-resource", protectedResource);
  app.get("/.well-known/oauth-protected-resource/mcp", protectedResource);
}
