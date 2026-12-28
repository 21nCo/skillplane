import { disconnectOAuthClient } from "@authfn/oauth-provider";
import { createHash } from "node:crypto";
import { clientDisplayName, type OAuthRuntime } from "./oauth-runtime.js";

interface ConnectionKey {
  readonly userId: string;
  readonly clientId: string;
  readonly resource: string;
}

/**
 * One stable ID per user, client and resource. The provider stores a new
 * consent row for every approval, so its row IDs change under an open page.
 */
export function oauthConnectionId(key: ConnectionKey): string {
  const digest = createHash("sha256")
    .update(JSON.stringify([key.userId, key.clientId, key.resource]))
    .digest("base64url");
  return `ocn_${digest}`;
}

export interface OAuthConnection {
  readonly consentId: string;
  readonly clientId: string;
  readonly clientName: string;
  readonly resource: string;
  readonly scopes: readonly string[];
  readonly grantedAt: Date;
  /**
   * When this user's newest token for the client and resource was issued,
   * which is the last code exchange or refresh. Skillplane does not record
   * each MCP request that presents an access token.
   */
  readonly lastTokenIssuedAt: Date | null;
}

interface ConnectionRow {
  readonly client_id: string;
  readonly client_name: string | null;
  readonly resource: string;
  readonly scopes: readonly string[];
  readonly granted_at: Date;
  readonly last_token_issued_at: Date | null;
}

/**
 * Lists the user's own connected clients. Disconnected clients are not returned.
 * The provider removes a consent before it revokes the grants, so a live grant
 * without a consent is an approval or a disconnect that failed part way: it stays
 * listed, and the user can disconnect it.
 */
export async function listConsents(
  runtime: OAuthRuntime,
  userId: string,
): Promise<OAuthConnection[]> {
  const result = await runtime.pool.query<ConnectionRow>(
    `SELECT c.client_id, COALESCE(registered.name, document.name) AS client_name,
            c.resource, c.scopes, c.created_at AS granted_at,
            (SELECT max(t.created_at)
               FROM authfn_oauth_provider_grants g
               JOIN authfn_oauth_provider_tokens t
                 ON t.grant_id = g.id AND t.kind = 'access'
              WHERE g.user_id = c.user_id
                AND g.client_id = c.client_id
                AND g.resource = c.resource
                AND (EXISTS (SELECT 1 FROM authfn_oauth_provider_codes source
                              WHERE source.id = t.source_id
                                AND source.claim_id = t.issuing_claim_id)
                  OR EXISTS (SELECT 1 FROM authfn_oauth_provider_tokens source
                              WHERE source.id = t.source_id
                                AND source.claim_id = t.issuing_claim_id))
            ) AS last_token_issued_at
       FROM (SELECT DISTINCT ON (client_id, resource) *
               FROM (SELECT id, user_id, client_id, resource, scopes, created_at,
                            true AS consented
                       FROM authfn_oauth_provider_consents
                      WHERE user_id = $1
                     UNION ALL
                     SELECT id, user_id, client_id, resource, scopes, created_at, false
                       FROM authfn_oauth_provider_grants
                      WHERE user_id = $1 AND revoked_at IS NULL) connected
              ORDER BY client_id, resource, consented DESC, created_at DESC, id DESC) c
       LEFT JOIN authfn_oauth_provider_clients registered
         ON registered.id = c.client_id
       LEFT JOIN authfn_oauth_provider_document_clients document
         ON document.id = c.client_id
      ORDER BY c.created_at DESC, c.id`,
    [userId],
  );
  return result.rows.map((row) => ({
    consentId: oauthConnectionId({
      userId,
      clientId: row.client_id,
      resource: row.resource,
    }),
    clientId: row.client_id,
    clientName: clientDisplayName(row.client_id, row.client_name),
    resource: row.resource,
    scopes: row.scopes,
    grantedAt: row.granted_at,
    lastTokenIssuedAt: row.last_token_issued_at,
  }));
}

export type ConsentRevocationResult = "revoked" | "not_found";

/**
 * Ends one of the user's own connections: its consent and every code, access
 * token and refresh token under it. Repeating it succeeds and finishes a
 * disconnect that failed part way. Another user's ID is `not_found`.
 */
export async function revokeConsent(
  runtime: OAuthRuntime,
  input: { readonly userId: string; readonly consentId: string },
): Promise<ConsentRevocationResult> {
  const known = await runtime.pool.query<{
    readonly client_id: string;
    readonly resource: string;
  }>(
    `SELECT client_id, resource FROM authfn_oauth_provider_consents WHERE user_id = $1
     UNION
     SELECT client_id, resource FROM authfn_oauth_provider_grants
      WHERE user_id = $1 AND revoked_at IS NULL
     UNION
     SELECT client_id, resource FROM authfn_oauth_provider_disconnects WHERE user_id = $1`,
    [input.userId],
  );
  const key = known.rows
    .map((row) => ({
      userId: input.userId,
      clientId: row.client_id,
      resource: row.resource,
    }))
    .find((candidate) => oauthConnectionId(candidate) === input.consentId);
  if (!key) return "not_found";
  await disconnectOAuthClient(runtime.store, { ...key, now: runtime.now });
  return "revoked";
}
