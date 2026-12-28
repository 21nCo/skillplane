import { createMcpAuthorizationServerMetadata } from "@mcpfn/auth";
import { OAUTH_SCOPES, type OAuthRuntime } from "./config.js";

export {
  metadataResponse,
  protectedResourceChallenge,
  protectedResourceMetadata,
} from "@skillplane/auth";

export function authorizationServerMetadata(
  runtime: Pick<OAuthRuntime, "issuer" | "resource">,
): ReturnType<typeof createMcpAuthorizationServerMetadata> {
  return createMcpAuthorizationServerMetadata({
    issuer: runtime.issuer,
    endpointPrefix: "/auth/oauth",
    dynamicRegistration: true,
    refreshTokenGrant: true,
    tokenRevocation: true,
    tokenEndpointAuthMethods: ["none"],
    supportedScopes: [...OAUTH_SCOPES],
    clientMetadataDocuments: true,
    extraMetadata: {
      response_modes_supported: ["query"],
      revocation_endpoint_auth_methods_supported: ["none"],
    },
  });
}
