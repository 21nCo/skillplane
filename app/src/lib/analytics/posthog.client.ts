import { browser, dev } from "$app/environment";
import { env } from "$env/dynamic/public";
import type {
  EventName,
  PostHog,
  Properties,
} from "posthog-js/dist/module.full.no-external";
import { removeEntryFromAddress } from "./entry-from.js";
import {
  explicitProductAnalyticsConfig,
  routePostHogRequests,
  withoutEntryFromInReplay,
} from "./posthog.config.js";

let initialization: Promise<PostHog | undefined> | undefined;
let missingKeyWarned = false;
let openedWithEntryFrom = false;

async function startPostHog(projectKey: string): Promise<PostHog> {
  // The SDK reads the address in many places, so it must not start before this.
  if (removeEntryFromAddress()) openedWithEntryFrom = true;
  const { default: posthog } = await import("posthog-js/dist/module.full.no-external");
  routePostHogRequests(posthog.requestRouter);
  const config = explicitProductAnalyticsConfig(env.PUBLIC_POSTHOG_HOST);
  posthog.init(
    projectKey,
    openedWithEntryFrom ? withoutEntryFromInReplay(config) : config,
  );
  return posthog;
}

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

  initialization ??= startPostHog(projectKey).catch((cause: unknown) => {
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
