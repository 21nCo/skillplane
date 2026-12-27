import type { PostHog, PostHogConfig } from "posthog-js/dist/module.full.no-external";
import { withoutEntryFrom } from "./entry-from.js";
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
      // Use the same subtree exclusion as autocapture, including the copy button.
      blockClass: "ph-no-capture",
      maskAllInputs: true,
      // Issuance responses contain the one-time credential even before it renders.
      recordBody: false,
    },
  };
}

/**
 * For a page that was opened with `entry_from`. The browser's own record of that page
 * load keeps the original URL, and replay reads it.
 */
export function withoutEntryFromInReplay(
  config: Partial<PostHogConfig>,
): Partial<PostHogConfig> {
  return {
    ...config,
    session_recording: {
      ...config.session_recording,
      // The SDK stops redacting request and response bodies once a mask function is set.
      recordBody: false,
      maskCapturedNetworkRequestFn: (request) => ({
        ...request,
        ...(request.name ? { name: withoutEntryFrom(request.name) } : {}),
      }),
    },
  };
}
