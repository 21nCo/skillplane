import type { RuntimeBindings } from "@skillplane/config";
import { fetchPostHog } from "@skillplane/observability";
import type { ExecutionContext } from "hono";
import { PostHog } from "posthog-node";
import type { SignupAttribution } from "./tenancy.js";

type WorkspacePostHog = Pick<PostHog, "capture" | "shutdown">;
export type WorkspacePostHogFactory = () => WorkspacePostHog;

export function recordWorkspaceCreated(
  context: {
    readonly env?: RuntimeBindings;
    readonly executionCtx: Pick<ExecutionContext, "waitUntil">;
  },
  distinctId: string,
  workspaceId: string,
  kind: "personal" | "organization",
  createPostHog?: WorkspacePostHogFactory,
  attribution?: SignupAttribution,
): void {
  const rawToken = context.env?.POSTHOG_PROJECT_TOKEN;
  const rawHost = context.env?.POSTHOG_HOST;
  const token = typeof rawToken === "string" ? rawToken.trim() : "";
  const host = typeof rawHost === "string" ? rawHost.trim() : "";
  if (!createPostHog && (!token || !host)) return;

  // Each creation uses a fresh queue so concurrent Workers do not share a flush.
  const delivery = (async () => {
    const client =
      createPostHog?.() ??
      new PostHog(token, {
        host,
        flushInterval: 0,
        disableGeoip: true,
        fetch: fetchPostHog,
      });
    const groups = { workspace: workspaceId };
    const properties = {
      workspaceId,
      ...(kind === "personal" && attribution?.signupFrom
        ? { signup_from: attribution.signupFrom }
        : {}),
      ...(kind === "personal" && attribution?.entryFrom
        ? { entry_from: attribution.entryFrom }
        : {}),
    };
    if (kind === "personal") {
      client.capture({
        distinctId,
        event: "account_created",
        groups,
        properties,
      });
    }
    client.capture({
      distinctId,
      event: "workspace_created",
      groups,
      properties: { ...properties, kind },
    });
    // Finish preparing queued events and flush the request-local client.
    await client.shutdown();
  })().catch(() => {
    console.error(
      JSON.stringify({ component: "api", event: "api.posthog.delivery.failed" }),
    );
  });

  try {
    context.executionCtx.waitUntil(delivery);
  } catch {
    // Node servers can finish delivery in the background without a Worker context.
  }
}
