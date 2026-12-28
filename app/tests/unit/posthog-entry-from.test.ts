import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type * as ReplayConfig from "posthog-js/lib/src/extensions/replay/external/config.js";
import { ENTRY_FROM_HEADER } from "@skillplane/auth/session";
import { readEntryFrom } from "../../src/lib/analytics/entry-from.js";
import {
  explicitProductAnalyticsConfig,
  withoutEntryFromInReplay,
} from "../../src/lib/analytics/posthog.config.js";

vi.mock("$app/environment", () => ({ browser: true, dev: false }));
vi.mock("$env/dynamic/public", () => ({
  env: {
    PUBLIC_POSTHOG_HOST: "https://analytics.example.test",
    PUBLIC_POSTHOG_KEY: "test-project-key",
  },
}));

const rejected = "Rejected-Entry@example.test";
const cleanUrl = "https://app.example.test/sign-in?from=hero-b";
const pageUrl = `${cleanUrl}&entry_from=${rejected}`;
const encodedUrl = `${cleanUrl}&%65ntry%5Ffrom=${rejected}`;
let location: URL;
let history: {
  state: Record<string, unknown> | null;
  pushState: () => void;
  replaceState: (state: Record<string, unknown>, title: string, url: string) => void;
};

beforeEach(() => {
  vi.resetModules();
  // The SDK reads these browser globals once, when its module loads.
  const events = { addEventListener: vi.fn(), removeEventListener: vi.fn() };
  location = new URL(pageUrl);
  history = {
    state: { "sveltekit:history": 1 },
    pushState: vi.fn(),
    replaceState: vi.fn(
      (state: Record<string, unknown>, _title: string, url: string) => {
        history.state = state;
        location.href = url;
      },
    ),
  };
  const document = {
    ...events,
    cookie: "",
    documentElement: {},
    location,
    readyState: "complete",
    referrer: "",
    visibilityState: "visible",
    createElement: () => ({ style: {}, pathname: "/sign-in", setAttribute: vi.fn() }),
    getElementsByTagName: () => [],
    querySelectorAll: () => [],
  };
  const browser = {
    ...events,
    document,
    history,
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

async function startWithRealSdk() {
  const { default: sdk } = await import("posthog-js/dist/module.full.no-external");
  const send = vi.spyOn(sdk, "_send_request").mockImplementation(() => undefined);
  const init = sdk.init.bind(sdk);
  const start = vi.spyOn(sdk, "init").mockImplementation((key, config) =>
    init(key, {
      ...config,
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
    }),
  );
  const { initializePostHog } =
    await import("../../src/lib/analytics/posthog.client.js");
  await initializePostHog();
  return { sdk, send, config: start.mock.calls[0]?.[1] };
}

it.each([
  ["literal", pageUrl],
  ["percent-encoded", encodedUrl],
])("keeps a %s entry_from out of everything the SDK sends", async (_name, href) => {
  location.href = href;
  const { sdk, send, config } = await startWithRealSdk();
  vi.useFakeTimers();
  sdk.capture("$pageview", {}, { send_instantly: true });
  sdk.identify("actor:one", { email: "one@example.test" });
  sdk.reloadFeatureFlags();
  await vi.advanceTimersByTimeAsync(5_000);

  const requests = send.mock.calls.map(([request]) => request);
  expect(requests.some(({ url }) => String(url).includes("/flags/"))).toBe(true);
  const sent = JSON.stringify(requests.map(({ url, data }) => ({ url, data })));
  expect(sent).toContain(`"$current_url":"${cleanUrl}"`);
  expect(sent).not.toContain(rejected);
  expect(JSON.stringify(sdk.persistence?.props)).not.toContain(rejected);
  expect(location.href).toBe(cleanUrl);
  expect(history.state).toMatchObject({ "sveltekit:history": 1 });
  expect(config?.session_recording?.recordBody).toBe(false);
});

it("leaves the address and the replay settings alone without entry_from", async () => {
  location.href = cleanUrl;
  const { config } = await startWithRealSdk();
  expect(history.replaceState).not.toHaveBeenCalled();
  expect(config?.session_recording).toEqual({
    blockClass: "ph-no-capture",
    maskAllInputs: true,
    recordBody: false,
  });
});

it("keeps the saved value on a refresh but not on a new visit", async () => {
  expect(readEntryFrom(new URL(pageUrl))).toEqual([rejected]);
  expect(readEntryFrom(new URL(cleanUrl))).toEqual([]);
  await startWithRealSdk();
  expect(readEntryFrom(new URL(location.href))).toBeUndefined();
  history.state = null;
  expect(readEntryFrom(new URL(location.href))).toEqual([]);
});

it.each([pageUrl, encodedUrl])(
  "cleans %s in replay and records no body",
  async (name) => {
    const { buildNetworkRequestOptions } = await vi.importActual<typeof ReplayConfig>(
      "posthog-js/lib/src/extensions/replay/external/config.js",
    );
    const config = withoutEntryFromInReplay(explicitProductAnalyticsConfig(undefined));
    const options = buildNetworkRequestOptions(config as never, { recordBody: true });
    expect(options.recordBody).toBe(false);
    expect(options.maskRequestFn?.({ name } as never)).toMatchObject({
      name: cleanUrl,
    });
    expect(config.session_recording?.maskAllInputs).toBe(true);
  },
);

it.each([
  ["opened with entry_from", withoutEntryFromInReplay],
  [
    "reloaded without it",
    (config: Parameters<typeof withoutEntryFromInReplay>[0]) => config,
  ],
])("redacts the entry_from header in replay on a page %s", async (_name, configure) => {
  const { buildNetworkRequestOptions } = await vi.importActual<typeof ReplayConfig>(
    "posthog-js/lib/src/extensions/replay/external/config.js",
  );
  const config = configure(
    explicitProductAnalyticsConfig("https://analytics.example.test"),
  );
  const options = buildNetworkRequestOptions(config as never, { recordHeaders: true });
  const recorded = options.maskRequestFn?.({
    name: "https://app.example.test/api/v1/workspaces",
    requestHeaders: { [ENTRY_FROM_HEADER]: "chatgpt-ad-b" },
  } as never);
  expect(options.recordHeaders).toBe(true);
  expect(recorded?.requestHeaders).toEqual({ [ENTRY_FROM_HEADER]: "redacted" });
});

it("keeps the replay block and drops bodies on a page opened with entry_from", async () => {
  location.href = pageUrl;
  const { config } = await startWithRealSdk();
  expect(config?.session_recording).toEqual({
    blockClass: "ph-no-capture",
    maskAllInputs: true,
    recordBody: false,
    maskCapturedNetworkRequestFn: expect.any(Function),
  });
});

it("drops bodies in replay when the project turns body recording on", async () => {
  const { buildNetworkRequestOptions } = await vi.importActual<typeof ReplayConfig>(
    "posthog-js/lib/src/extensions/replay/external/config.js",
  );
  const options = buildNetworkRequestOptions(
    explicitProductAnalyticsConfig(undefined) as never,
    { recordHeaders: true, recordBody: true },
  );
  expect(options.recordBody).toBe(false);
});
