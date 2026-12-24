import {
  OAUTH_METADATA_PATH,
  type OAuthProviderPluginRuntimeConfig,
} from "@authfn/oauth-provider";
import {
  normalizeOAuthConfig,
  verifyAccessToken as verifyLegacyAccessToken,
} from "@skillplane/authfn-mcp-oauth";
import {
  beginConsent,
  createOAuthConsentPlugin,
  type AuthorizeDecision,
} from "./oauth-consent.js";
import { clientNetwork } from "./oauth-requests.js";
import { OAUTH_SCOPES, type OAuthRuntime } from "./oauth-runtime.js";

/** Where AuthFn serves the authorization server metadata of RFC 8414. */
export const AUTHORIZATION_SERVER_METADATA_PATH = `/auth${OAUTH_METADATA_PATH}`;

/** Composes `@authfn/oauth-provider` with Skillplane's clients, scopes and consent page. */
export function createSkillplaneOAuth(
  runtime: OAuthRuntime,
  authorize: AuthorizeDecision,
) {
  return {
    consentPlugin: createOAuthConsentPlugin(runtime, authorize),
    providerRuntime: {
      clients: [],
      resources: [{ resource: runtime.resource, scopes: [...OAUTH_SCOPES] }],
      registration: {
        dynamic: true,
        metadataDocuments: true,
        redirectPolicy: {
          allowLocalhostLoopback: true,
          allowedNativeSchemes: ["cursor"],
        },
        rateLimit: { perIp: 10, global: 200, windowSeconds: 60 },
        resolveClientIp: clientNetwork,
        fetch: runtime.fetcher,
      },
      loginRequired: ({ request }) => beginConsent(runtime, request),
      consent: ({ request, user }) => beginConsent(runtime, request, user.id),
      now: runtime.now,
    } satisfies OAuthProviderPluginRuntimeConfig,
  };
}

/** Checks tokens of the previous authorization server until the MCP Worker moves too. */
export function verifyAccessToken(
  runtime: OAuthRuntime,
  token: string,
  options: Parameters<typeof verifyLegacyAccessToken>[2],
): ReturnType<typeof verifyLegacyAccessToken> {
  return verifyLegacyAccessToken(normalizeOAuthConfig(runtime), token, options);
}

export { verifyOAuthAccessToken } from "@authfn/oauth-provider";
export {
  copyOAuthLifecycleEvents,
  copyOAuthLifecycleEventsSafely,
} from "./oauth-audit.js";
export {
  listConsents,
  revokeConsent,
  type ConsentRevocationResult,
  type OAuthConnection,
} from "./oauth-connections.js";
export { noStoreHeaders } from "./oauth-errors.js";
export { CONNECTION_LIFETIME_MS, handleOAuthRequest } from "./oauth-requests.js";
export {
  createOAuthRuntime,
  OAUTH_SCOPES,
  type OAuthRuntime,
  type OAuthScope,
  type SkillplaneOAuthConfig,
} from "./oauth-runtime.js";
export {
  metadataResponse,
  protectedResourceChallenge,
  protectedResourceMetadata,
  readBearerToken,
  type VerifiedOAuthPrincipal,
} from "@skillplane/authfn-mcp-oauth";
