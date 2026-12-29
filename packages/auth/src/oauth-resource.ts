import {
  bearerChallengeResponse,
  createProtectedResourceMetadata,
  protectedResourceMetadataUrl,
} from "@mcpfn/auth";
import { noStoreHeaders } from "./oauth-errors.js";
import { isOAuthScope, OAUTH_SCOPES, type OAuthRuntime } from "./oauth-runtime.js";

/** RFC 9728 metadata: which authorization server issues tokens for the MCP resource. */
export function protectedResourceMetadata(
  runtime: Pick<OAuthRuntime, "issuer" | "resource">,
): ReturnType<typeof createProtectedResourceMetadata> {
  return createProtectedResourceMetadata({
    resource: runtime.resource,
    authorizationServers: [runtime.issuer],
    scopesSupported: [...OAUTH_SCOPES],
    resourceName: "Skillplane MCP",
  });
}

export function metadataResponse(value: object): Response {
  return new Response(JSON.stringify(value), {
    status: 200,
    headers: noStoreHeaders({
      "content-type": "application/json",
      "access-control-allow-origin": "*",
    }),
  });
}

/** The `WWW-Authenticate` value that sends an MCP client to sign in or ask for scopes. */
export function protectedResourceChallenge(
  runtime: Pick<OAuthRuntime, "resource">,
  options: {
    readonly error?: "invalid_token" | "insufficient_scope";
    readonly scopes?: readonly string[];
  } = {},
): string {
  // skills:policy is a right of access keys only, so it is no OAuth scope.
  const scopes =
    options.scopes?.filter(
      (scope) => isOAuthScope(scope) || scope === "skills:policy",
    ) ?? [];
  const insufficientScope = options.error === "insufficient_scope";
  const response = bearerChallengeResponse(
    insufficientScope ? 403 : 401,
    protectedResourceMetadataUrl(runtime.resource),
    {
      error: options.error ?? "invalid_token",
      description: insufficientScope
        ? "The Bearer credential lacks required scopes"
        : "A valid Bearer access token is required",
      ...(scopes.length > 0 ? { scope: scopes.join(" ") } : {}),
    },
  );
  return response.headers.get("www-authenticate") ?? "Bearer";
}
