import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type * as PostHogSdk from "posthog-js/dist/module.full.no-external";
import {
  explicitProductAnalyticsConfig,
  maskEntryFrom,
} from "../../src/lib/analytics/posthog.config.js";

const rejected = "Rejected-Entry@example.test";
const pageUrl = `https://app.example.test/sign-in?from=hero-b&entry_from=${rejected}`;

beforeEach(() => {
  // The SDK reads these browser globals once, when its module loads.
  const events = { addEventListener: vi.fn(), removeEventListener: vi.fn() };
  const location = new URL(pageUrl);
  const document = {
    ...events,
    cookie: "",
    documentElement: {},
    location,
    readyState: "complete",
    referrer: "",
    visibilityState: "visible",
    createElement: () => ({ style: {}, setAttribute: vi.fn() }),
    getElementsByTagName: () => [],
    querySelectorAll: () => [],
  };
  const browser = {
    ...events,
    document,
    history: { pushState: vi.fn(), replaceState: vi.fn() },
    location,
    navigator: { userAgent: "test-agent", onLine: true },
    screen: { height: 800, width: 1200 },
  };
  vi.stubGlobal("window", browser);
  for (const [name, value] of Object.entries(browser)) vi.stubGlobal(name, value);
});

afterEach(() => {
  vi.clearAllTimers();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

it("keeps a rejected entry_from out of page views, flag requests and stored state", async () => {
  vi.useFakeTimers();
  const { default: sdk } = await vi.importActual<typeof PostHogSdk>(
    "posthog-js/dist/module.full.no-external",
  );
  const send = vi.spyOn(sdk, "_send_request").mockImplementation(() => undefined);
  sdk.init("test-project-key", {
    ...maskEntryFrom(explicitProductAnalyticsConfig("https://analytics.example.test")),
    persistence: "memory",
    request_batching: false,
    capture_pageview: false,
    // These recorders need a full DOM, which the unit test environment lacks.
    autocapture: false,
    capture_dead_clicks: false,
    capture_exceptions: false,
    capture_heatmaps: false,
    capture_performance: false,
    disable_session_recording: true,
    disable_surveys: true,
  });
  sdk.capture("$pageview", {}, { send_instantly: true });
  sdk.identify("actor:one", { email: "one@example.test" });
  sdk.reloadFeatureFlags();
  await vi.advanceTimersByTimeAsync(5_000);

  const requests = send.mock.calls.map(([request]) => request);
  const urls = requests.map(({ url }) => String(url));
  expect(urls.some((url) => url.includes("/flags/"))).toBe(true);
  const sent = JSON.stringify(requests.map(({ url, data }) => ({ url, data })));
  expect(sent).toContain("from=hero-b&entry_from=<masked>");
  expect(sent).not.toContain(rejected);
  expect(JSON.stringify(sdk.persistence?.props)).not.toContain(rejected);
});

it("masks entry_from in recorded network entries and keeps the rest", () => {
  const config = maskEntryFrom(explicitProductAnalyticsConfig(undefined));
  const mask = config.session_recording?.maskCapturedNetworkRequestFn;
  expect(config.session_recording?.maskAllInputs).toBe(true);
  expect(mask?.({ name: pageUrl } as never)).toEqual({
    name: "https://app.example.test/sign-in?from=hero-b&entry_from=<masked>",
  });
});
