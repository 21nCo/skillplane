import {
  acknowledgeOAuthLifecycleEvents,
  readOAuthLifecycleEvents,
  type OAuthLifecycleEvent,
  type OAuthLifecycleEventKind,
} from "@authfn/oauth-provider";
import { AuthFnError } from "authfn";
import {
  redactAuditMetadata,
  writeControlPlaneAuditEvent,
} from "@skillplane/observability";
import { oauthConnectionId } from "./oauth-connections.js";
import type { OAuthRuntime } from "./oauth-runtime.js";

export interface OAuthAuditInput {
  readonly id: string;
  readonly eventType: string;
  readonly action: string;
  readonly outcome: "success" | "denied" | "error";
  readonly userId: string;
  readonly clientId: string;
  readonly requestId: string;
  readonly occurredAt: Date;
  readonly metadata: Readonly<Record<string, unknown>>;
}

function isDuplicateRow(error: unknown): boolean {
  return (error as { readonly code?: unknown } | null)?.code === "23505";
}

/**
 * Records one OAuth decision in the audit ledger, under the user's own workspace
 * when there is one: a user can approve a client before having any.
 * Writing the same `id` again changes nothing, so a copy can be retried.
 */
export async function writeOAuthAudit(
  runtime: OAuthRuntime,
  input: OAuthAuditInput,
): Promise<void> {
  const workspace = await runtime.pool.query<{ readonly workspace_id: string }>(
    `SELECT w.id AS workspace_id
       FROM workspace_memberships m
       JOIN workspaces w ON w.id = m.workspace_id
      WHERE m.user_id = $1
      ORDER BY (w.kind = 'personal') DESC, m.created_at, m.id
      LIMIT 1`,
    [input.userId],
  );
  try {
    await writeControlPlaneAuditEvent(runtime.pool, {
      id: input.id,
      workspaceId: workspace.rows[0]?.workspace_id ?? null,
      eventType: input.eventType,
      action: input.action,
      outcome: input.outcome,
      actorType: "user",
      actorId: input.userId,
      userId: input.userId,
      requestId: input.requestId,
      resourceType: "oauth_client",
      resourceId: input.clientId,
      channel: "oauth",
      occurredAt: input.occurredAt,
      metadata: input.metadata,
    });
  } catch (error) {
    if (isDuplicateRow(error)) return;
    throw error;
  }
  await runtime.emit({
    type: input.eventType,
    requestId: input.requestId,
    outcome: input.outcome,
    actorId: input.userId,
    clientId: input.clientId,
    metadata: redactAuditMetadata(input.metadata).value,
  });
}

const LIFECYCLE_AUDIT = {
  "oauth.consent.granted": { action: "oauth.consent", outcome: "success" },
  "oauth.consent.revoked": { action: "oauth.consent.revoke", outcome: "success" },
  "oauth.refresh.rotated": { action: "oauth.token.refresh", outcome: "success" },
  "oauth.refresh.reuse_detected": { action: "oauth.token.refresh", outcome: "error" },
  "oauth.token.revoked": { action: "oauth.token.revoke", outcome: "success" },
} as const satisfies Record<
  OAuthLifecycleEventKind,
  Pick<OAuthAuditInput, "action" | "outcome">
>;

interface AuthorizedScopes {
  readonly grant_id: string;
  readonly scopes: readonly string[];
}

/**
 * The scopes an approval or a rotation handed out. Events do not carry them, so
 * read them from the grant or access token the same transition stored.
 */
async function authorizedScopes(
  runtime: OAuthRuntime,
  event: OAuthLifecycleEvent,
): Promise<AuthorizedScopes | undefined> {
  if (event.kind === "oauth.consent.granted") {
    const grant = await runtime.pool.query<AuthorizedScopes>(
      `SELECT id AS grant_id, scopes
         FROM authfn_oauth_provider_grants
        WHERE user_id = $1 AND client_id = $2 AND resource = $3 AND created_at >= $4
        ORDER BY created_at, id
        LIMIT 1`,
      [event.userId, event.clientId, event.resource, event.occurredAt],
    );
    return grant.rows[0];
  }
  if (event.kind === "oauth.refresh.rotated") {
    // A refresh that lost a race leaves a token its refresh token did not claim.
    const issued = await runtime.pool.query<AuthorizedScopes>(
      `SELECT t.grant_id, t.scopes
         FROM authfn_oauth_provider_tokens t
         JOIN authfn_oauth_provider_tokens source
           ON source.id = t.source_id AND source.claim_id = t.issuing_claim_id
        WHERE t.grant_id = $1 AND t.kind = 'access' AND t.created_at = $2
        LIMIT 1`,
      [event.grantId, event.occurredAt],
    );
    return issued.rows[0];
  }
  return undefined;
}

/**
 * Names what an event records, so that copying it again is a no-op. Requests
 * that disconnect the same client together, or that finish a disconnect which
 * failed part way, can each store an event. The newest grant made before them is
 * the same for all, and a later connection has a newer one.
 */
async function auditId(
  runtime: OAuthRuntime,
  event: OAuthLifecycleEvent,
): Promise<string> {
  if (event.kind === "oauth.consent.revoked") {
    const ended = await runtime.pool.query<{ readonly id: string }>(
      `SELECT id
         FROM authfn_oauth_provider_grants
        WHERE user_id = $1 AND client_id = $2 AND resource = $3 AND created_at <= $4
        ORDER BY created_at DESC, id DESC
        LIMIT 1`,
      [event.userId, event.clientId, event.resource, event.occurredAt],
    );
    const grant = ended.rows[0];
    if (grant) return `audit:disconnect:${grant.id}`;
  }
  return `audit:${event.id}`;
}

/**
 * Whether a disconnect has stored its event while its tokens still work. Those of
 * a deleted user never do.
 */
async function isUnfinishedDisconnect(
  runtime: OAuthRuntime,
  event: OAuthLifecycleEvent,
): Promise<boolean> {
  if (event.kind !== "oauth.consent.revoked") return false;
  const live = await runtime.pool.query(
    `SELECT 1
       FROM authfn_oauth_provider_grants
      WHERE user_id = $1 AND client_id = $2 AND resource = $3 AND created_at <= $4
        AND revoked_at IS NULL
        AND EXISTS (SELECT 1 FROM authfn_users WHERE id = $1)
      LIMIT 1`,
    [event.userId, event.clientId, event.resource, event.occurredAt],
  );
  return live.rows.length > 0;
}

async function copyEvent(
  runtime: OAuthRuntime,
  event: OAuthLifecycleEvent,
): Promise<void> {
  const authorized = await authorizedScopes(runtime, event);
  const grantId = event.grantId ?? authorized?.grant_id;
  await writeOAuthAudit(runtime, {
    ...LIFECYCLE_AUDIT[event.kind],
    id: await auditId(runtime, event),
    eventType: event.kind,
    userId: event.userId,
    clientId: event.clientId,
    requestId: event.id,
    occurredAt: event.occurredAt,
    metadata: {
      resource: event.resource,
      ...(grantId ? { grantId } : {}),
      ...(authorized ? { scopes: authorized.scopes } : {}),
      ...(event.tokenKind ? { revokedKind: event.tokenKind } : {}),
      ...(event.kind === "oauth.consent.revoked"
        ? { consentId: oauthConnectionId(event), clientId: event.clientId }
        : {}),
    },
  });
}

/**
 * Events copied by one call, small because a token response waits for it. The
 * next call continues with the rest.
 */
const COPY_LIMIT = 25;

/**
 * Copies the provider's undelivered lifecycle events into the audit ledger. The
 * provider keeps each event until it is acknowledged, so events left by an
 * earlier failure or a stopped request are copied by a later call. An event that
 * cannot be copied does not hold back the others. With a `userId` it copies all
 * events of that user, and fails when one has to stay.
 */
export async function copyOAuthLifecycleEvents(
  runtime: OAuthRuntime,
  userId?: string,
): Promise<void> {
  let after: string | undefined;
  let copiedCount = 0;
  do {
    const page = await readOAuthLifecycleEvents(runtime.store, {
      ...(after ? { after } : {}),
      limit: COPY_LIMIT,
      now: runtime.now,
    });
    const copied: string[] = [];
    const failures: unknown[] = [];
    const due = userId
      ? page.events.filter((event) => event.userId === userId)
      : page.events.slice(0, COPY_LIMIT - copiedCount);
    for (const event of due) {
      try {
        if (await isUnfinishedDisconnect(runtime, event)) {
          if (userId) failures.push(new Error("A disconnect is unfinished"));
          continue;
        }
        await copyEvent(runtime, event);
        copied.push(event.id);
      } catch (error) {
        failures.push(error);
      }
    }
    await acknowledgeOAuthLifecycleEvents(runtime.store, copied);
    if (failures.length > 0) {
      throw new AggregateError(failures, "OAuth lifecycle events were not copied");
    }
    copiedCount += copied.length;
    after = page.nextCursor ?? undefined;
  } while (after && (userId || copiedCount < COPY_LIMIT));
}

/** Deleting an account erases its events, so it is refused until they are copied. */
export async function copyOAuthEventsBeforeDeletion(
  runtime: OAuthRuntime,
  userId: string,
): Promise<void> {
  try {
    await copyOAuthLifecycleEvents(runtime, userId);
  } catch {
    throw new AuthFnError(
      "AUTHFN_INTERNAL_ERROR",
      "The account cannot be deleted until its connection history is recorded",
      { status: 503, retryable: true },
    );
  }
}

/**
 * Copies a deleted user's remaining events before the provider erases them: those
 * stored after `copyOAuthEventsBeforeDeletion`, while the user still existed. The
 * provider erases a user after the account deletion, and also from a request that
 * finds its user gone, which runs no hook. Both begin by deleting the user's
 * grants, so the copy belongs there. When it fails nothing is erased, and the
 * events stay stored for the next copy.
 */
export function withEventsCopiedBeforeErasure(runtime: OAuthRuntime): OAuthRuntime {
  const { database } = runtime.store;
  const deleteMany: typeof database.deleteMany = async (query) => {
    const owner =
      query.model === "oauth_provider_grants"
        ? query.where.find(({ field }) => field === "userId")
        : undefined;
    if (typeof owner?.value === "string") {
      await copyOAuthLifecycleEvents(runtime, owner.value);
    }
    return database.deleteMany(query);
  };
  return {
    ...runtime,
    store: {
      ...runtime.store,
      database: new Proxy(database, {
        get: (target, key) =>
          key === "deleteMany" ? deleteMany : (Reflect.get(target, key) as unknown),
      }),
    },
  };
}

/**
 * Copies events after an OAuth request has been answered. A failure is reported
 * and never changes that answer: the tokens are already issued or revoked, and
 * the events stay stored for the next copy.
 */
export async function copyOAuthLifecycleEventsSafely(
  runtime: OAuthRuntime,
  requestId: string,
): Promise<void> {
  try {
    await copyOAuthLifecycleEvents(runtime);
  } catch {
    try {
      await runtime.emit({
        type: "oauth.lifecycle.copy_failed",
        requestId,
        outcome: "error",
      });
    } catch {
      // The events stay stored, so nothing is lost by a failed report.
    }
  }
}
