import { cleanupProjectionRetention } from "./retention.js";
import {
  PostgresPublicProjectionDirectory,
  applyPublicStatsProjectionCheckpoint,
  applyRegionalPublicProjection,
  createImmutableObjectPublicationStore,
  createPostgresResourceRoutingDirectory,
  createPostgresWorkspacePlacementDirectory,
  drainRegionalProjectionOutbox,
} from "@skillplane/control-plane";
import {
  createControlDatabaseClient,
  createRegionalDatabaseClient,
} from "@skillplane/db";
import {
  createBackgroundJobRegistry,
  drainBackgroundJobs,
  runReviewNoticeJob,
  type BackgroundJobDrainResult,
  type BackgroundJobHandler,
  type ReviewNoticeDelivery,
  type ReviewNoticeMessage,
} from "@skillplane/domain";
import {
  createSkillplaneSendFn,
  renderReviewNoticeEmail,
  type CloudflareEmailBinding,
} from "@skillplane/email";

interface HyperdriveBinding {
  readonly connectionString: string;
}

interface ProjectionBindings {
  readonly CONTROL_DATABASE: HyperdriveBinding;
  readonly CELL_DATABASE: HyperdriveBinding;
  readonly CELL_BUNDLES: R2Bucket;
  readonly PUBLIC_BUNDLES: R2Bucket;
  readonly SKILLPLANE_REGION_ID: string;
  readonly SEND_EMAIL?: CloudflareEmailBinding;
  readonly SKILLPLANE_OTP_FROM?: string;
  readonly RUNTIME_ENV?: "local" | "preview" | "production";
  readonly OAUTH_ISSUER?: string;
  readonly REVIEW_NOTICE_DEFAULT?: string;
  readonly REVIEW_NOTICE_DEFAULT_SINCE?: string;
}

const DEFINITE_EMAIL_REFUSALS = new Set([
  "E_BINDING_UNAVAILABLE",
  "E_DAILY_LIMIT_EXCEEDED",
  "E_INTERNAL_SERVER_ERROR",
  "E_INVALID_MESSAGE",
  "E_RATE_LIMIT_EXCEEDED",
  "E_RATE_LIMITED",
  "E_RECIPIENT_NOT_ALLOWED",
  "E_RECIPIENT_PLAN_RESTRICTED",
  "E_RECIPIENT_SUPPRESSED",
  "E_SERVICE_UNAVAILABLE",
  "E_TEMPORARY_FAILURE",
]);

/**
 * Sends one mail for each person, so a blocked address stops nobody else.
 * "refused" means that every address was refused for certain, "unsent" that no
 * mail was handed over; only then may the notice be sent again.
 */
export async function sendProjectionReviewNotice(
  bindings: Pick<
    ProjectionBindings,
    "SEND_EMAIL" | "SKILLPLANE_OTP_FROM" | "RUNTIME_ENV" | "OAUTH_ISSUER"
  >,
  message: ReviewNoticeMessage,
  signal: AbortSignal,
): Promise<ReviewNoticeDelivery> {
  if (
    !bindings.SKILLPLANE_OTP_FROM ||
    typeof bindings.SEND_EMAIL?.send !== "function"
  ) {
    return "refused";
  }
  let content: ReturnType<typeof renderReviewNoticeEmail>;
  let email: ReturnType<typeof createSkillplaneSendFn>;
  try {
    content = renderReviewNoticeEmail(message.changes);
    email = createSkillplaneSendFn({
      binding: bindings.SEND_EMAIL,
      from: bindings.SKILLPLANE_OTP_FROM,
      environment: bindings.RUNTIME_ENV ?? "local",
      signInUrl: bindings.OAUTH_ISSUER ?? "",
    });
  } catch {
    return "unsent";
  }
  let result: ReviewNoticeDelivery = "unsent";
  try {
    for (const recipient of message.recipients) {
      if (signal.aborted) break;
      try {
        await email.client.email({
          userId: message.workspaceId,
          to: [recipient],
          ...content,
        });
        result = "sent";
      } catch (error) {
        const refused =
          error instanceof Error &&
          "code" in error &&
          typeof error.code === "string" &&
          DEFINITE_EMAIL_REFUSALS.has(error.code);
        // The provider may have accepted the mail before an unknown error.
        if (!refused) result = "sent";
        else if (result === "unsent") result = "refused";
      }
    }
    return result;
  } finally {
    await email.close().catch(() => undefined);
  }
}

// Each one-minute tick spends at most 45s starting projection events and 10s
// retiring retained rows; background jobs then get their own 10s to start
// runs, so neither side can starve the other.
const BACKGROUND_JOB_BUDGET_MS = 10_000;

function connectionString(value: HyperdriveBinding | undefined, name: string) {
  if (!value?.connectionString) throw new Error(`${name}_UNAVAILABLE`);
  return value.connectionString;
}

export async function drainProjectionCell(
  bindings: ProjectionBindings,
  options: { readonly jobHandlers?: readonly BackgroundJobHandler[] } = {},
): Promise<{
  readonly processed: number;
  readonly failed: number;
  readonly jobs: BackgroundJobDrainResult;
}> {
  const regionId = bindings.SKILLPLANE_REGION_ID.trim();
  if (!regionId) throw new Error("SKILLPLANE_REGION_ID_UNAVAILABLE");
  const control = createControlDatabaseClient({
    connectionString: connectionString(bindings.CONTROL_DATABASE, "CONTROL_DATABASE"),
    applicationName: `skillplane-projection-control-${regionId}`,
    maxConnections: 2,
  });
  const regional = createRegionalDatabaseClient({
    connectionString: connectionString(bindings.CELL_DATABASE, "CELL_DATABASE"),
    applicationName: `skillplane-projection-regional-${regionId}`,
    maxConnections: 2,
  });
  try {
    const registry = createBackgroundJobRegistry(
      options.jobHandlers ?? [
        {
          kind: "review.notice",
          run: (job) =>
            runReviewNoticeJob(
              {
                regionalPool: regional.pool,
                controlPool: control.pool,
                appAuthority: bindings.OAUTH_ISSUER,
                defaultRecipients: bindings.REVIEW_NOTICE_DEFAULT,
                defaultSince: bindings.REVIEW_NOTICE_DEFAULT_SINCE,
                send: (message, signal) =>
                  sendProjectionReviewNotice(bindings, message, signal),
              },
              job,
            ),
        },
      ],
    );
    const placements = createPostgresWorkspacePlacementDirectory(control.pool);
    const regionalStore = createImmutableObjectPublicationStore(bindings.CELL_BUNDLES);
    const publicStore = createImmutableObjectPublicationStore(bindings.PUBLIC_BUNDLES);
    const directory = new PostgresPublicProjectionDirectory(control.pool);
    const resourceDirectory = createPostgresResourceRoutingDirectory(control.pool);
    // Jobs run even when projection work fails, and that failure is rethrown
    // after them so the tick still reports it.
    const projection = drainRegionalProjectionOutbox({
      regionId,
      database: regional.pool,
      limit: 50_000,
      // Stop starting work after 45s; an in-flight operation may finish later.
      maxDurationMs: 45_000,
      process: (event) =>
        applyRegionalPublicProjection({
          event,
          placements,
          regionalStore,
          publicStore,
          directory,
          resourceDirectory,
          async applyPublicStats({
            eventId,
            workspaceId,
            fencingEpoch,
            sequence,
            eventType,
            agentSkillUses,
            totalSkills,
          }) {
            await applyPublicStatsProjectionCheckpoint({
              database: control.pool,
              eventId,
              workspaceId,
              eventType,
              fencingEpoch,
              sequence,
              agentSkillUses,
              totalSkills,
            });
          },
          async resolveWorkspaceSlug(workspaceId) {
            const result = await control.pool.query<{ slug: string }>(
              "SELECT slug FROM workspaces WHERE id = $1 LIMIT 1",
              [workspaceId],
            );
            return result.rows[0]?.slug ?? null;
          },
        }).then(() => undefined),
      onEvent(event) {
        console.info(
          JSON.stringify({
            event: `public_projection.${event.type}`,
            regionId,
            eventId: event.eventId,
            ...(event.errorCode ? { errorCode: event.errorCode } : {}),
          }),
        );
      },
    }).then(async (result) => {
      await cleanupProjectionRetention({
        regionalDatabase: regional.pool,
        controlDatabase: control.pool,
      });
      return result;
    });
    const projected = await projection.then(
      (result) => ({ ok: true as const, result }),
      (error: unknown) => ({ ok: false as const, error }),
    );
    const jobs = await drainBackgroundJobs({
      database: regional.pool,
      registry,
      workerId: `projection-${regionId}`,
      maxDurationMs: BACKGROUND_JOB_BUDGET_MS,
      onEvent(event) {
        console.info(
          JSON.stringify({
            event: `background_job.${event.type}`,
            regionId,
            jobId: event.jobId,
            ...(event.kind ? { kind: event.kind } : {}),
            ...(event.attempt ? { attempt: event.attempt } : {}),
          }),
        );
      },
    }).then(
      (result) => ({ ok: true as const, result }),
      (error: unknown) => ({ ok: false as const, error }),
    );
    if (!projected.ok && !jobs.ok) {
      throw new AggregateError(
        [projected.error, jobs.error],
        "PROJECTION_TICK_FAILED: projection and background jobs both failed",
      );
    }
    if (!projected.ok) throw projected.error;
    if (!jobs.ok) throw jobs.error;
    return { ...projected.result, jobs: jobs.result };
  } finally {
    await Promise.allSettled([regional.close(), control.close()]);
  }
}

export default {
  scheduled(
    _controller: ScheduledController,
    bindings: ProjectionBindings,
    context: ExecutionContext,
  ) {
    context.waitUntil(drainProjectionCell(bindings).then(() => undefined));
  },
};
