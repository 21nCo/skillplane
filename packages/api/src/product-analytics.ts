import type { RuntimeBindings } from "@skillplane/config";
import type { ExecutionContext } from "hono";
import { PostHog } from "posthog-node/edge";

export type WorkspacePostHog = Pick<PostHog, "capture" | "flush">;

export async function recordWorkspaceCreated(
  context: {
    readonly env?: RuntimeBindings;
    readonly executionCtx: Pick<ExecutionContext, "waitUntil">;
  },
  distinctId: string,
  workspaceId: string,
  kind: "personal" | "organization",
  configuredClient?: WorkspacePostHog | null,
): Promise<void> {
  if (configuredClient === null) return;
  const rawToken = context.env?.POSTHOG_PROJECT_TOKEN;
  const rawHost = context.env?.POSTHOG_HOST;
  const token = typeof rawToken === "string" ? rawToken.trim() : "";
  const host = typeof rawHost === "string" ? rawHost.trim() : "";
  if (!configuredClient && (!token || !host)) return;

  // Each creation uses a fresh queue so concurrent Workers do not share a flush.
  const delivery = (async () => {
    const client =
      configuredClient ??
      new PostHog(token, { host, flushInterval: 0, disableGeoip: true });
    const groups = { workspace: workspaceId };
    if (kind === "personal") {
      client.capture({ distinctId, event: "account_created", groups });
    }
    client.capture({
      distinctId,
      event: "workspace_created",
      groups,
      properties: { kind },
    });
    await client.flush();
  })().catch(() => {
    console.error(
      JSON.stringify({ component: "api", event: "api.posthog.delivery.failed" }),
    );
  });

  try {
    context.executionCtx.waitUntil(delivery);
  } catch {
    // Direct requests and local servers may have no Worker execution context.
    await delivery;
  }
}
