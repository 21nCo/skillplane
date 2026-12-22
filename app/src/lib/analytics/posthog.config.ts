import type { PostHog, PostHogConfig } from "posthog-js/dist/module.full.no-external";
import { postHogCloudRegion, postHogOrigin } from "./posthog-origin.mjs";

const postHogUiHost = "https://us.posthog.com";

export function routePostHogRequests(router: PostHog["requestRouter"]): void {
  // The SDK searches for cloud host substrings, which also match custom origins.
  Object.defineProperty(router, "region", {
    configurable: true,
    get: () => postHogCloudRegion(router.apiHost) ?? "custom",
  });
}

export function explicitProductAnalyticsConfig(
  apiHost: string | undefined,
): Partial<PostHogConfig> {
  return {
    api_host: postHogOrigin(apiHost),
    ui_host: postHogUiHost,
    defaults: "2026-05-30",
    advanced_disable_flags: false,
    autocapture: true,
    capture_dead_clicks: true,
    capture_exceptions: true,
    capture_heatmaps: true,
    capture_pageleave: "if_capture_pageview",
    capture_pageview: "history_change",
    capture_performance: true,
    disable_external_dependency_loading: true,
    disable_session_recording: false,
    disable_surveys: false,
    persistence: "localStorage+cookie",
    person_profiles: "identified_only",
    rageclick: true,
    session_recording: {
      maskAllInputs: true,
    },
  };
}

/** Keeps the raw landing `entry_from` value out of every URL the SDK sends or stores. */
export function maskEntryFrom(config: Partial<PostHogConfig>): Partial<PostHogConfig> {
  return {
    ...config,
    // This option also masks the SDK's built-in list of ad click identifiers.
    mask_personal_data_properties: true,
    custom_personal_data_properties: ["entry_from"],
    session_recording: {
      ...config.session_recording,
      // Recorded network entries include the page URL and skip the options above.
      maskCapturedNetworkRequestFn: (request) => ({
        ...request,
        ...(request.name
          ? { name: request.name.replace(/([?&]entry_from=)[^&#]*/gu, "$1<masked>") }
          : {}),
      }),
    },
  };
}
