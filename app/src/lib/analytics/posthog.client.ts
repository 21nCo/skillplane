import { browser, dev } from "$app/environment";
import { env } from "$env/dynamic/public";
import type {
  EventName,
  PostHog,
  Properties,
} from "posthog-js/dist/module.full.no-external";
import {
  explicitProductAnalyticsConfig,
  maskEntryFrom,
  routePostHogRequests,
} from "./posthog.config.js";

let initialization: Promise<PostHog | undefined> | undefined;
let missingKeyWarned = false;

export function initializePostHog(): Promise<PostHog | undefined> {
  if (!browser) return Promise.resolve(undefined);

  const projectKey = env.PUBLIC_POSTHOG_KEY?.trim();
  if (!projectKey) {
    if (dev && !missingKeyWarned) {
      console.warn(
        "PostHog analytics are disabled because PUBLIC_POSTHOG_KEY is not configured.",
      );
      missingKeyWarned = true;
    }
    return Promise.resolve(undefined);
  }

  initialization ??= import("posthog-js/dist/module.full.no-external")
    .then(({ default: posthog }) => {
      routePostHogRequests(posthog.requestRouter);
      posthog.init(
        projectKey,
        maskEntryFrom(explicitProductAnalyticsConfig(env.PUBLIC_POSTHOG_HOST)),
      );
      return posthog;
    })
    .catch((cause: unknown) => {
      console.error("PostHog analytics initialization failed.", cause);
      initialization = undefined;
      return undefined;
    });

  return initialization;
}

export function identifyPostHog(distinctId: string, properties?: Properties): void {
  void initializePostHog()
    .then((posthog) => {
      posthog?.identify(distinctId, properties);
    })
    .catch((cause: unknown) => {
      console.error("PostHog identify failed.", cause);
    });
}

export function capturePostHog(event: EventName, properties?: Properties): void {
  void initializePostHog()
    .then((posthog) => {
      posthog?.capture(event, properties);
    })
    .catch((cause: unknown) => {
      console.error("PostHog event capture failed.", cause);
    });
}

export function resetPostHog(): void {
  void initializePostHog()
    .then((posthog) => {
      posthog?.reset(true);
    })
    .catch((cause: unknown) => {
      console.error("PostHog analytics reset failed.", cause);
    });
}
