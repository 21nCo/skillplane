import { createAuthFnTokenAuthority, readBearerToken } from "@mcpfn/auth";
import { authenticateServicePrincipalRequest } from "@skillplane/api";
import type { ApiServices } from "@skillplane/api";
import {
  DomainError,
  authorize,
  isWorkspaceRole,
  type Principal,
  type ServicePrincipal,
  type UserPrincipal,
  type WorkspaceAction,
} from "@skillplane/domain";
import {
  protectedResourceChallenge,
  verifyOAuthAccessToken,
  type OAuthRuntime,
} from "@skillplane/auth";

export type McpScope =
  | "skills:read"
  | "skills:write"
  | "skills:amend"
  | "skills:publish"
  | "skills:policy"
  | "contexts:read"
  | "contexts:write";

export interface OAuthMcpIdentity {
  readonly kind: "oauth";
  readonly actorType: "user";
  readonly actorId: string;
  readonly userId: string;
  readonly credentialId: string;
  readonly credentialKind: "oauth_access_token";
  readonly clientId: string;
  readonly scopes: readonly string[];
  readonly expiresAt: Date;
}

export interface ServiceMcpIdentity {
  readonly kind: "service";
  readonly actorType: "service_principal";
  readonly actorId: string;
  readonly servicePrincipalId: string;
  readonly userId: string | null;
  readonly credentialId: string;
  readonly credentialKind: "service_principal";
  readonly workspaceId: string;
  readonly displayName: string;
  readonly role: ServicePrincipal["role"];
  readonly scopes: ServicePrincipal["scopes"];
}

export type McpIdentity = OAuthMcpIdentity | ServiceMcpIdentity;

interface MembershipRow {
  readonly role: string;
}

export class McpAuthenticationError extends Error {
  readonly status: 401 | 403;
  readonly scopes: readonly McpScope[];

  constructor(status: 401 | 403, message: string, scopes: readonly McpScope[] = []) {
    super(message);
    this.name = "McpAuthenticationError";
    this.status = status;
    this.scopes = scopes;
  }
}

/** What the token authority throws for a token that is not active for this resource. */
class InactiveAccessTokenError extends McpAuthenticationError {
  constructor() {
    super(401, "The bearer credential is invalid");
  }
}

/**
 * Verifies an access token of Skillplane's authorization server. Only an inactive
 * token is a 401, which makes the client sign in again; a failed lookup is
 * rethrown as it is, so an outage does not disconnect anyone.
 */
async function authenticateOAuth(
  runtime: OAuthRuntime,
  token: string,
): Promise<OAuthMcpIdentity> {
  const authority = createAuthFnTokenAuthority({
    issuer: runtime.issuer,
    verifyAccessToken: (value, { resource }) =>
      verifyOAuthAccessToken(runtime.store, value, { resource, now: runtime.now }),
  });
  const verified = await authority
    .verifier(runtime.resource, {
      invalidTokenError: InactiveAccessTokenError,
      // Local development serves MCP over loopback HTTP.
      allowInsecureLoopbackResource: true,
    })
    .verifyAccessToken(token);
  const { subject, tokenId } = verified.extra ?? {};
  if (
    typeof subject !== "string" ||
    typeof tokenId !== "string" ||
    verified.expiresAt === undefined
  ) {
    throw new InactiveAccessTokenError();
  }
  return {
    kind: "oauth",
    actorType: "user",
    actorId: subject,
    userId: subject,
    credentialId: tokenId,
    credentialKind: "oauth_access_token",
    clientId: verified.clientId,
    scopes: verified.scopes,
    expiresAt: new Date(verified.expiresAt * 1_000),
  };
}

function normalizeRequiredScopes(values: readonly string[]): readonly McpScope[] {
  return [
    ...new Set(
      values.filter(
        (value): value is McpScope =>
          value === "skills:read" ||
          value === "skills:write" ||
          value === "skills:amend" ||
          value === "skills:publish" ||
          value === "skills:policy" ||
          value === "contexts:read" ||
          value === "contexts:write",
      ),
    ),
  ].sort();
}

export function amendmentPolicyWriteAction(
  kind: McpIdentity["kind"],
): "skills:policy" | "skills:publish" {
  return kind === "service" ? "skills:policy" : "skills:publish";
}

function bearerKind(token: string | undefined): McpIdentity["kind"] {
  return token?.startsWith("spk_") ? "service" : "oauth";
}

function scopesForToolCall(
  message: unknown,
  kind: McpIdentity["kind"],
): readonly McpScope[] {
  if (!message || typeof message !== "object" || Array.isArray(message)) return [];
  const record = message as {
    readonly method?: unknown;
    readonly params?: {
      readonly name?: unknown;
      readonly arguments?: unknown;
    };
  };
  if (record.method !== "tools/call" || typeof record.params?.name !== "string") {
    return [];
  }
  switch (record.params.name) {
    case "workspaces_list":
    case "skill_usage_report":
    case "skills_list":
    case "skills_search":
    case "skill_asset_retrieve":
    case "skill_versions_list":
    case "skill_versions_diff":
    case "skill_candidates_list":
    case "skill_candidates_waiting":
    case "skill_resolve":
    case "skill_verification_plan_get":
    case "skill_verification_run_get":
    case "skill_dependency_upgrades_get":
    case "skill_amendment_policy_get":
      return ["skills:read"];
    case "skill_retrieve": {
      const args = record.params.arguments;
      const hasContext =
        args !== null &&
        args !== undefined &&
        typeof args === "object" &&
        !Array.isArray(args) &&
        "context" in args;
      return hasContext ? ["contexts:read", "skills:read"] : ["skills:read"];
    }
    case "context_get":
    case "contexts_list":
    case "context_knowledge_history":
    case "context_notes_list":
      return ["contexts:read"];
    case "skill_amend":
    case "skill_candidate_withdraw":
      return ["skills:amend"];
    case "skill_composition_candidate_create":
    case "skill_dependency_upgrade":
    case "skill_execution_report":
    case "skill_verification_run_start":
    case "skill_verification_evidence_add":
    case "skill_verification_run_complete":
      return ["skills:read", "skills:write"];
    case "skill_create": {
      const args = record.params.arguments;
      const composed =
        args !== null &&
        typeof args === "object" &&
        !Array.isArray(args) &&
        "composition" in args &&
        args.composition != null;
      return composed ? ["skills:read", "skills:write"] : ["skills:write"];
    }
    case "skill_visibility_update":
    case "skill_archive":
    case "skill_restore":
      return ["skills:write"];
    case "skill_version_lifecycle_update":
    case "skill_candidate_approve":
    case "skill_candidate_reject":
      return ["skills:publish"];
    case "skill_amendment_policy_update":
      return [amendmentPolicyWriteAction(kind)];
    case "context_create":
    case "context_update":
    case "context_archive":
    case "context_restore":
    case "context_knowledge_update":
    case "context_note_upsert":
      return ["contexts:write"];
    default:
      return [];
  }
}

export async function requiredScopesForRequest(
  request: Request,
  kind = bearerKind(readBearerToken(request)),
): Promise<readonly McpScope[]> {
  if (request.method !== "POST") return [];
  try {
    const body: unknown = await request.clone().json();
    const messages = Array.isArray(body) ? body : [body];
    return normalizeRequiredScopes(
      messages.flatMap((message) => scopesForToolCall(message, kind)),
    );
  } catch {
    return [];
  }
}

async function authenticateService(
  services: ApiServices,
  request: Request,
): Promise<ServiceMcpIdentity> {
  let authenticated: Awaited<ReturnType<typeof authenticateServicePrincipalRequest>>;
  try {
    authenticated = await authenticateServicePrincipalRequest(request, services);
  } catch (error) {
    if (error instanceof DomainError && error.status === 401) {
      throw new McpAuthenticationError(401, "The bearer credential is invalid");
    }
    throw error;
  }
  if (!authenticated) {
    throw new McpAuthenticationError(401, "The bearer credential is invalid");
  }
  const principal = authenticated.principal;
  return {
    kind: "service",
    actorType: "service_principal",
    actorId: principal.actorId,
    servicePrincipalId: principal.servicePrincipalId,
    userId: principal.delegatedUserId ?? null,
    credentialId: authenticated.credentialId,
    credentialKind: authenticated.credentialKind,
    workspaceId: principal.workspaceId,
    displayName: principal.displayName ?? "Service principal",
    role: principal.role,
    scopes: principal.scopes,
  };
}

export function assertMcpScopes(
  identity: McpIdentity,
  requiredScopes: readonly McpScope[],
): void {
  const scopes = identity.scopes as readonly string[];
  const missing = requiredScopes.filter((scope) => !scopes.includes(scope));
  if (missing.length > 0) {
    throw new McpAuthenticationError(
      403,
      "The bearer credential lacks a required scope",
      missing,
    );
  }
}

export async function authenticateMcpBearerCredential(
  token: string,
  request: Request,
  services: ApiServices,
): Promise<McpIdentity> {
  if (!token.trim()) {
    throw new McpAuthenticationError(401, "A valid bearer credential is required");
  }
  if (bearerKind(token) === "oauth") {
    return authenticateOAuth(services.auth.oauth, token);
  }
  const headers = new Headers(request.headers);
  headers.set("authorization", `Bearer ${token}`);
  return authenticateService(
    services,
    new Request(request.url, { method: request.method, headers }),
  );
}

export async function authenticateMcpRequest(
  request: Request,
  services: ApiServices,
  additionalScopes: readonly McpScope[] = [],
): Promise<McpIdentity> {
  const token = readBearerToken(request);
  if (!token) {
    throw new McpAuthenticationError(401, "A valid bearer credential is required");
  }
  const identity = await authenticateMcpBearerCredential(token, request, services);
  const requiredScopes = normalizeRequiredScopes([
    ...(await requiredScopesForRequest(request, identity.kind)),
    ...additionalScopes,
  ]);
  assertMcpScopes(identity, requiredScopes);
  return identity;
}

export function mcpAuthenticationResponse(
  services: ApiServices | null,
  error: McpAuthenticationError,
): Response {
  const runtime = services?.auth.oauth ?? {
    resource: "https://mcp.skillplane.dev/mcp",
  };
  const challenge = protectedResourceChallenge(runtime, {
    error: error.status === 403 ? "insufficient_scope" : "invalid_token",
    ...(error.scopes.length > 0 ? { scopes: error.scopes } : {}),
  });
  return new Response(
    JSON.stringify({
      error: error.status === 403 ? "insufficient_scope" : "invalid_token",
      error_description: error.message,
    }),
    {
      status: error.status,
      headers: {
        "cache-control": "no-store",
        "content-type": "application/json",
        pragma: "no-cache",
        "www-authenticate": challenge,
        "x-content-type-options": "nosniff",
      },
    },
  );
}

export async function principalForWorkspace(
  services: ApiServices,
  identity: McpIdentity,
  workspaceId: string,
  action: WorkspaceAction,
  options: { readonly allowPublicWithoutMembership?: boolean } = {},
): Promise<Principal | null> {
  if (identity.kind === "service") {
    if (identity.workspaceId !== workspaceId) {
      if (options.allowPublicWithoutMembership) return null;
      throw new Error("WORKSPACE_FORBIDDEN");
    }
    const principal: ServicePrincipal = {
      kind: "service",
      actorId: identity.actorId,
      servicePrincipalId: identity.servicePrincipalId,
      workspaceId: identity.workspaceId,
      displayName: identity.displayName,
      role: identity.role,
      scopes: identity.scopes,
      ...(identity.userId ? { delegatedUserId: identity.userId } : {}),
    };
    authorize(principal, action);
    return principal;
  }
  const membership = await services.controlDatabase.pool.query<MembershipRow>(
    `SELECT role
       FROM workspace_memberships
      WHERE workspace_id = $1 AND user_id = $2
      LIMIT 1`,
    [workspaceId, identity.userId],
  );
  const row = membership.rows[0];
  if (!row || !isWorkspaceRole(row.role)) {
    if (options.allowPublicWithoutMembership) return null;
    throw new Error("WORKSPACE_FORBIDDEN");
  }
  const principal: UserPrincipal = {
    kind: "user",
    actorId: identity.userId,
    userId: identity.userId,
    sessionId: `oauth-token:${identity.credentialId}`,
    workspaceId,
    role: row.role,
  };
  authorize(principal, action);
  return principal;
}
