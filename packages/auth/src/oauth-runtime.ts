import type { OAuthStore } from "@authfn/oauth-provider";
import type { DatabaseClient } from "@skillplane/db";
import type { BoundPostgres } from "@superfunctions/db/adapters/drizzle";
import { createHmac } from "node:crypto";
import type { Pool } from "pg";

export const OAUTH_SCOPES = [
  "skills:read",
  "skills:write",
  "skills:amend",
  "skills:publish",
  "contexts:read",
  "contexts:write",
  "audit:read",
] as const;
export type OAuthScope = (typeof OAUTH_SCOPES)[number];

export const OAUTH_SCOPE_DESCRIPTIONS = {
  "skills:read":
    "Read skill records, published versions, unpublished proposals, and review information you can access",
  "skills:write": "Create skills and manage skill records, visibility, and lifecycle",
  "skills:amend": "Propose improvements and new versions for review",
  "skills:publish":
    "Approve or reject reviews, publish approved skill versions, and manage skill amendment policies",
  "contexts:read": "Read context knowledge and shared agent notes",
  "contexts:write":
    "Create and update context details, knowledge, and shared notes, and archive or restore contexts",
  "audit:read": "Read audit history for resources you can access",
} as const satisfies Readonly<Record<OAuthScope, string>>;

export interface OAuthSecurityEvent {
  readonly type: string;
  readonly requestId: string;
  readonly outcome: string;
  readonly actorId?: string;
  readonly clientId?: string;
  readonly metadata?: Readonly<Record<string, unknown>>;
}

export interface SkillplaneOAuthConfig {
  readonly issuer: string;
  readonly resource: string;
  readonly tokenPepper: string;
  /** Fetches Client ID Metadata Documents. */
  readonly fetcher?: typeof fetch;
  /** Accepts `http://localhost` redirect URIs in metadata documents; on unless `false`. */
  readonly allowDocumentLocalhostRedirects?: boolean;
}

/** Runs one statement, on the pool or in an open transaction. */
export type OAuthQueryable = Pick<BoundPostgres, "query">;

export interface OAuthRuntime {
  readonly pool: Pool;
  /** Where `@authfn/oauth-provider` keeps its grants, tokens and events. */
  readonly store: OAuthStore;
  readonly issuer: string;
  readonly resource: string;
  readonly tokenPepper: string;
  readonly fetcher: typeof fetch;
  readonly allowDocumentLocalhostRedirects: boolean;
  readonly now: () => Date;
  readonly emit: (event: OAuthSecurityEvent) => Promise<void>;
}

function canonicalUrl(value: string, field: string): string {
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    throw new Error(`${field} must be an absolute URL`);
  }
  const localHttp =
    parsed.protocol === "http:" &&
    ["localhost", "127.0.0.1", "[::1]"].includes(parsed.hostname);
  if (
    (parsed.protocol !== "https:" && !localHttp) ||
    parsed.username ||
    parsed.password ||
    parsed.search ||
    parsed.hash ||
    /\/{2,}/u.test(parsed.pathname)
  ) {
    throw new Error(
      `${field} must be a canonical HTTPS URL, or a loopback HTTP URL for local development`,
    );
  }
  return parsed.toString().replace(/\/$/u, "");
}

export function createOAuthRuntime(input: {
  readonly database: DatabaseClient;
  readonly config: SkillplaneOAuthConfig;
  readonly now?: () => Date;
  readonly emit: (event: OAuthSecurityEvent) => Promise<void> | void;
}): OAuthRuntime {
  if (input.config.tokenPepper.length < 32) {
    throw new Error("OAuth token pepper must contain at least 32 characters");
  }
  return {
    pool: input.database.pool,
    store: { database: input.database.adapter, namespace: "authfn" },
    issuer: canonicalUrl(input.config.issuer, "issuer"),
    resource: canonicalUrl(input.config.resource, "resource"),
    tokenPepper: input.config.tokenPepper,
    // Workers reject a detached fetch, so keep its receiver.
    fetcher: (input.config.fetcher ?? fetch).bind(globalThis),
    allowDocumentLocalhostRedirects:
      input.config.allowDocumentLocalhostRedirects ?? true,
    now: input.now ?? (() => new Date()),
    emit: async (event) => {
      await input.emit(event);
    },
  };
}

export function keyedHash(value: string, pepper: string): string {
  return createHmac("sha256", pepper).update(value).digest("hex");
}

export function isOAuthScope(value: string): value is OAuthScope {
  return (OAUTH_SCOPES as readonly string[]).includes(value);
}

/** The name to show for a client: its own, or the host or ID that identifies it. */
export function clientDisplayName(clientId: string, name: string | null): string {
  const declared = name?.trim();
  if (declared) return declared;
  return clientId.startsWith("https://") ? new URL(clientId).hostname : clientId;
}

export function oauthRequestId(request: Request): string {
  const value = request.headers.get("x-request-id")?.trim();
  return value && /^[A-Za-z0-9._:-]{1,200}$/u.test(value)
    ? value
    : `oauth:${crypto.randomUUID()}`;
}
