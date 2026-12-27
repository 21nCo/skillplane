import { readFileSync } from "node:fs";
import { autocapturePropertiesForElement } from "posthog-js/lib/src/autocapture.js";
import { describe, expect, it, vi } from "vitest";
import type * as PostHogSdk from "posthog-js/dist/module.full.no-external";
import {
  explicitProductAnalyticsConfig,
  routePostHogRequests,
} from "../../src/lib/analytics/posthog.config.js";

const posthog = vi.hoisted(() => ({
  capture: vi.fn(),
  identify: vi.fn(),
  init: vi.fn(),
  requestRouter: {},
  reset: vi.fn(),
}));
const publicEnv = vi.hoisted(() => ({
  PUBLIC_POSTHOG_HOST: "https://user.skillplane.dev",
  PUBLIC_POSTHOG_KEY: "phc_test_project_key",
}));

vi.mock("$app/environment", () => ({ browser: true, dev: false }));
vi.mock("$env/dynamic/public", () => ({ env: publicEnv }));
vi.mock("posthog-js/dist/module.full.no-external", () => ({ default: posthog }));

describe("PostHog browser configuration", () => {
  it("enables product analytics, web analytics, error tracking, and replay", () => {
    expect(explicitProductAnalyticsConfig("https://user.skillplane.dev")).toEqual({
      api_host: "https://user.skillplane.dev",
      ui_host: "https://us.posthog.com",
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
        blockClass: "ph-no-capture",
        maskAllInputs: true,
        recordBody: false,
      },
    });
  });

  it("blocks the credential and both copy states in the shared reveal", () => {
    const page = readFileSync(
      new URL("../../src/routes/(app)/settings/agents/+page.svelte", import.meta.url),
      "utf8",
    );
    const reveal = page.split("{#snippet secretBody()}")[1];
    const [snippet, dialog] = reveal.split("<Dialog");
    const wrapper = snippet.match(/<div class="([^"]+)">([\s\S]*?)<\/div>/u);
    const config = explicitProductAnalyticsConfig(undefined);
    expect(wrapper?.[1]).toBe(`secret ${config.session_recording?.blockClass}`);
    expect(wrapper?.[2]).toContain("<code>{issuance.credential}</code>");
    expect(wrapper?.[2].match(/void copyCredential\(\)/gu)).toHaveLength(2);
    expect(page.match(/\{issuance\.credential\}/gu)).toHaveLength(1);
    expect(page.match(/\{@render secretBody\(\)\}/gu)).toHaveLength(2);
    expect(dialog.split("</Dialog>")[0]).toContain("{@render secretBody()}");
    expect(dialog.split("{#if !secretOpen}")[1]).toContain("{@render secretBody()}");
  });

  it("suppresses click properties inside the replay block and keeps safe clicks", () => {
    const { session_recording: replay } = explicitProductAnalyticsConfig(undefined);
    function click(tagName: string, textContent: string, className: string) {
      const element = { nodeType: 1, attributes: [], getAttribute: () => null };
      const target = {
        ...element,
        tagName,
        childNodes: [{ nodeType: 3, textContent }],
        parentNode: { ...element, tagName: "DIV", className },
      };
      return autocapturePropertiesForElement(target as unknown as Element, {
        e: new Event("click"),
        maskAllElementAttributes: false,
        maskAllText: false,
        elementsChainAsString: true,
        disableCaptureUrlHashes: false,
      });
    }

    const blocked = { explicitNoCapture: true, props: {} };
    const classes = `secret ${replay?.blockClass}`;
    expect(click("CODE", "test-api-token", classes)).toEqual(blocked);
    expect(click("BUTTON", "Copy", classes)).toEqual(blocked);
    expect(click("BUTTON", "Copied", classes)).toEqual(blocked);
    expect(click("BUTTON", "Rotate", "row-actions").props.$el_text).toBe("Rotate");
  });

  it("uses PostHog US cloud when no browser host is configured", () => {
    expect(explicitProductAnalyticsConfig(undefined).api_host).toBe(
      "https://us.i.posthog.com",
    );
  });

  it.each([
    ["https://app.posthog.com", "https://us.i.posthog.com"],
    ["https://us.posthog.com", "https://us.i.posthog.com"],
    ["https://us-assets.i.posthog.com", "https://us.i.posthog.com"],
    ["https://eu.posthog.com", "https://eu.i.posthog.com"],
    ["https://eu-assets.i.posthog.com", "https://eu.i.posthog.com"],
  ])("routes cloud alias %s to its regional ingest origin", (alias, origin) => {
    expect(explicitProductAnalyticsConfig(alias).api_host).toBe(origin);
  });

  it("uses the configured HTTPS origin", () => {
    expect(
      explicitProductAnalyticsConfig("https://analytics.example.test/").api_host,
    ).toBe("https://analytics.example.test");
  });

  it.each([
    "http://analytics.example.test",
    "https://analytics.example.test/api",
    "https://analytics.example.test/?query=1",
    "https://analytics.example.test/proxy/..",
    "https://*.example.test",
    "https://analytics.example.test;invalid",
  ])("rejects an insecure or non-origin analytics host %s", (host) => {
    expect(() => explicitProductAnalyticsConfig(host)).toThrow(
      "PUBLIC_POSTHOG_HOST must be an HTTPS origin",
    );
  });

  it("allows the isolated development PostHog proxy", () => {
    expect(
      explicitProductAnalyticsConfig("https://user-dev.skillplane.dev").api_host,
    ).toBe("https://user-dev.skillplane.dev");
  });

  it("rejects IPv6 literals for browser analytics", () => {
    expect(() => explicitProductAnalyticsConfig("https://[2001:db8::10]:8443")).toThrow(
      "PUBLIC_POSTHOG_HOST must use a DNS hostname or IPv4 address",
    );
  });

  it("captures at a custom origin that starts with a PostHog cloud hostname", async () => {
    const { default: sdk } = await vi.importActual<typeof PostHogSdk>(
      "posthog-js/dist/module.full.no-external",
    );
    const origin = "https://us.i.posthog.com.example.test";
    vi.useFakeTimers();
    const sendRequest = vi
      .spyOn(sdk, "_send_request")
      .mockImplementation(() => undefined);
    try {
      routePostHogRequests(sdk.requestRouter);
      sdk.init("test-project-key", {
        ...explicitProductAnalyticsConfig(origin),
        persistence: "memory",
        request_batching: false,
        capture_pageview: false,
        autocapture: false,
        advanced_disable_flags: true,
        advanced_disable_decide: true,
      });
      sdk.capture("workspace_switched", {}, { send_instantly: true });
      expect(sendRequest.mock.calls.map(([request]) => request.url)).toContain(
        `${origin}/e/`,
      );
    } finally {
      vi.clearAllTimers();
      vi.useRealTimers();
      sendRequest.mockRestore();
    }
  });

  it("does not initialize the SDK or capture events without a project key", async () => {
    const key = publicEnv.PUBLIC_POSTHOG_KEY;
    publicEnv.PUBLIC_POSTHOG_KEY = "";
    try {
      const { capturePostHog, initializePostHog } =
        await import("../../src/lib/analytics/posthog.client.js");
      capturePostHog("workspace_switched");
      await expect(initializePostHog()).resolves.toBeUndefined();
      expect(posthog.init).not.toHaveBeenCalled();
      expect(posthog.capture).not.toHaveBeenCalled();
    } finally {
      publicEnv.PUBLIC_POSTHOG_KEY = key;
    }
  });

  it("queues identify, capture, and reset while the browser SDK initializes", async () => {
    const { capturePostHog, identifyPostHog, resetPostHog } =
      await import("../../src/lib/analytics/posthog.client.js");

    identifyPostHog("actor:one", { email: "one@example.test" });
    capturePostHog("workspace_switched");
    expect(resetPostHog()).toBeUndefined();

    await vi.waitFor(() => {
      expect(posthog.init).toHaveBeenCalledOnce();
      expect(posthog.identify).toHaveBeenCalledWith("actor:one", {
        email: "one@example.test",
      });
      expect(posthog.capture).toHaveBeenCalledWith("workspace_switched", undefined);
      expect(posthog.reset).toHaveBeenCalledOnce();
      expect(posthog.reset).toHaveBeenCalledWith(true);
    });
  });
});
