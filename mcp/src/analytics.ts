import { decodeSessionId, PostHog } from "@posthog/mcp";
import type { RuntimeBindings } from "@skillplane/config";
import { fetchPostHog, redactAuditMetadata } from "@skillplane/observability";
import type { McpAuditRecord } from "./audit.js";

export function isPostHogSessionId(value: string): boolean {
  return decodeSessionId(value) !== null;
}

export function createPostHogResolver(
  configuredPostHog: PostHog | null | undefined,
): (bindings: RuntimeBindings | null | undefined) => PostHog | null {
  if (configuredPostHog !== undefined) {
    return () => configuredPostHog;
  }

  let cached:
    | {
        readonly token: string;
        readonly host: string;
        readonly client: PostHog | null;
      }
    | undefined;

  return (bindings) => {
    const token = bindings?.POSTHOG_PROJECT_TOKEN?.trim();
    const host = bindings?.POSTHOG_HOST?.trim();
    if (!token || !host) return null;
    if (cached?.token === token) {
      if (cached.host === host) return cached.client;
    }

    try {
      const client = new PostHog(token, {
        host,
        enableExceptionAutocapture: true,
        fetch: fetchPostHog,
      });
      cached = { token, host, client };
      return client;
    } catch {
      console.error(
        JSON.stringify({
          component: "mcp",
          event: "mcp.posthog.initialize.failed",
        }),
      );
      cached = { token, host, client: null };
      return null;
    }
  };
}

function captureSkillRetrieved(
  posthog: Pick<PostHog, "capture">,
  event: McpAuditRecord,
): void {
  try {
    const { value: caller } = redactAuditMetadata({
      clientName: event.caller.clientName,
      agentName: event.caller.agentName,
    });
    posthog.capture({
      event: "skill_retrieved",
      distinctId:
        event.identity.kind === "service"
          ? event.identity.servicePrincipalId
          : event.identity.actorId,
      groups: { workspace: event.workspaceId },
      properties: {
        workspaceId: event.workspaceId,
        tool: event.tool,
        skillId: event.skillId,
        versionId: event.versionId,
        ...(event.contextId ? { contextId: event.contextId } : {}),
        ...caller,
        ...(event.identity.kind === "service"
          ? { $process_person_profile: false }
          : {}),
      },
    });
  } catch {
    console.error(
      JSON.stringify({ component: "mcp", event: "mcp.posthog.capture.failed" }),
    );
  }
}

export function createRetrievalAnalytics(posthog: Pick<PostHog, "capture">) {
  const pending = new Map<string, McpAuditRecord>();
  return {
    stage: (event: McpAuditRecord): void => {
      if (
        event.outcome === "success" &&
        (event.tool === "skill_retrieve" || event.tool === "skill_asset_retrieve") &&
        event.skillId &&
        event.versionId
      ) {
        pending.set(event.requestId, event);
      }
    },
    hasPending: () => pending.size > 0,
    confirm: (requestId: string): void => {
      const event = pending.get(requestId);
      if (!event) return;
      pending.delete(requestId);
      captureSkillRetrieved(posthog, event);
    },
  };
}

export async function flushPostHog(
  posthog: PostHog,
  waitUntil?: (promise: Promise<unknown>) => void,
): Promise<void> {
  const reportFailure = () => {
    console.error(
      JSON.stringify({
        component: "mcp",
        event: "mcp.posthog.flush.failed",
      }),
    );
  };
  let flush: Promise<void>;
  try {
    flush = Promise.resolve(posthog.flush()).catch(reportFailure);
  } catch {
    reportFailure();
    return;
  }
  if (waitUntil) {
    try {
      waitUntil(flush);
      return;
    } catch {
      // Test and non-Worker runtimes do not always expose a live waitUntil.
    }
  }
  await flush;
}
