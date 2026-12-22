import { mkdir } from "node:fs/promises";
import { resolve } from "node:path";
import AxeBuilder from "@axe-core/playwright";
import { expect, test, type BrowserContext, type Page } from "@playwright/test";
import {
  startWorkspaceBrowserHarness,
  type WorkspaceBrowserHarness,
} from "./support/workspace-browser-harness.js";

let harness: WorkspaceBrowserHarness;
const screenshotDirectory = resolve(
  process.cwd(),
  ".conduct",
  "screenshots",
  "phase-13",
);

async function authenticate(
  context: BrowserContext,
  actor: "owner" | "viewer" = "owner",
): Promise<void> {
  const viewer = actor === "viewer";
  await context.addCookies([
    {
      name: "__Secure-skillplane.session",
      value: viewer ? harness.invitedSessionToken : harness.sessionToken,
      domain: "localhost",
      path: "/",
      httpOnly: true,
      secure: true,
      sameSite: "Lax",
    },
    {
      name: "skillplane.csrf",
      value: viewer ? harness.invitedCsrfToken : harness.csrfToken,
      domain: "localhost",
      path: "/",
      secure: true,
      sameSite: "Lax",
    },
  ]);
}

async function expectAccessible(page: Page): Promise<void> {
  const result = await new AxeBuilder({ page })
    .withTags(["wcag2a", "wcag2aa", "wcag21aa", "wcag22aa"])
    .analyze();
  expect(
    result.violations.map((violation) => ({
      id: violation.id,
      impact: violation.impact,
      targets: violation.nodes.map((node) => node.target),
    })),
  ).toEqual([]);
}

function waitForAnalyticsSnapshot(page: Page, skillId: string) {
  return page.waitForResponse((response) => {
    const request = response.request();
    if (
      new URL(response.url()).pathname !== "/datafn/query" ||
      request.method() !== "POST"
    ) {
      return false;
    }
    const query = request.postDataJSON();
    return (
      query?.resource === "analyticsSnapshots" && query.filters?.skillId === skillId
    );
  });
}

test.beforeAll(async () => {
  await mkdir(screenshotDirectory, { recursive: true });
  harness = await startWorkspaceBrowserHarness();
  await harness.seedObservability();
});

test.afterAll(async () => {
  await harness?.close();
});

test("@analytics renders database-backed workspace and skill metrics with role-safe navigation", async ({
  browser,
  context,
  page,
}) => {
  // The first page load compiles the app, which can take most of the default budget.
  test.setTimeout(120_000);
  await authenticate(context);
  await page.setViewportSize({ width: 1440, height: 900 });
  const legacyReads: string[] = [];
  function trackLegacyReads(analyticsPage: Page): void {
    analyticsPage.on("request", (request) => {
      const path = new URL(request.url()).pathname;
      if (request.method() === "GET" && path.startsWith("/api/v1/analytics/")) {
        legacyReads.push(path);
      }
    });
  }
  trackLegacyReads(page);
  const snapshotResponse = waitForAnalyticsSnapshot(page, "");
  await page.goto(`${harness.origin}/${harness.workspaceSlug}/analytics`);
  await expect(
    page.getByRole("heading", { name: "Workspace analytics" }),
  ).toBeVisible();
  await expect(page.getByText("Successful retrievals")).toBeVisible();
  await expect(page.getByText("11", { exact: true }).first()).toBeVisible();
  await expect(page.getByText("Caller-declared agents").first()).toBeVisible();
  await expect(page.getByText("Codex Desktop")).toBeVisible();
  expect((await snapshotResponse).ok()).toBe(true);
  await expectAccessible(page);
  await page.screenshot({
    path: resolve(screenshotDirectory, "workspace-analytics-desktop-dark.png"),
    fullPage: true,
  });

  const reloadResponse = waitForAnalyticsSnapshot(page, "");
  await page.reload();
  expect((await reloadResponse).ok()).toBe(true);
  await expect(page.getByText("11", { exact: true }).first()).toBeVisible();
  await page.goto(
    `${harness.origin}/${harness.workspaceSlug}/skills/${harness.skillSlug}`,
  );
  const skillResponse = waitForAnalyticsSnapshot(page, harness.skillId);
  await page
    .getByRole("navigation", { name: "Skill" })
    .getByRole("link", {
      name: "Analytics",
    })
    .click();
  await expect(page.getByRole("heading", { name: "Skill analytics" })).toBeVisible();
  await expect(page.getByText("Current-version adoption")).toBeVisible();
  expect((await skillResponse).ok()).toBe(true);

  const viewerContext = await browser.newContext();
  await authenticate(viewerContext, "viewer");
  const viewerPage = await viewerContext.newPage();
  trackLegacyReads(viewerPage);
  const viewerResponse = waitForAnalyticsSnapshot(viewerPage, "");
  await viewerPage.goto(`${harness.origin}/${harness.workspaceSlug}/analytics`);
  await expect(
    viewerPage.getByRole("heading", { name: "Workspace analytics" }),
  ).toBeVisible();
  await expect(
    viewerPage
      .getByRole("complementary", { name: "Application navigation" })
      .getByRole("link", { name: "Audit" }),
  ).toHaveCount(0);
  await expect(
    viewerPage.getByRole("navigation", { name: "Workspace" }).getByRole("link", {
      name: "Analytics",
    }),
  ).toBeVisible();
  expect((await viewerResponse).ok()).toBe(true);
  await viewerContext.close();
  expect(legacyReads).toEqual([]);
});

test("@analytics exposes an actionable error and retry state", async ({
  context,
  page,
}) => {
  await authenticate(context);
  let fail = true;
  await page.route("**/datafn/query", async (route) => {
    if (!fail || route.request().postDataJSON()?.resource !== "analyticsSnapshots") {
      await route.continue();
      return;
    }
    await route.fulfill({
      status: 503,
      contentType: "application/json",
      body: JSON.stringify({
        ok: false,
        error: {
          code: "ANALYTICS_UNAVAILABLE",
          message: "Analytics rollups are temporarily unavailable.",
          requestId: "request:analytics-retry",
        },
      }),
    });
  });
  await page.goto(`${harness.origin}/${harness.workspaceSlug}/analytics`);
  await expect(
    page.getByRole("heading", { name: "Analytics could not be loaded" }),
  ).toBeVisible();
  await page.screenshot({
    path: resolve(screenshotDirectory, "workspace-analytics-error-retry.png"),
    fullPage: true,
  });
  fail = false;
  await page.getByRole("button", { name: "Retry" }).click();
  await expect(page.getByText("Successful retrievals")).toBeVisible();
});

test("@audit filters and exports redacted history while denying viewer detail", async ({
  browser,
  context,
  page,
}) => {
  await authenticate(context);
  await page.goto(`${harness.origin}/${harness.workspaceSlug}/audit`);
  await expect(page.getByRole("heading", { name: "Workspace audit" })).toBeVisible();
  await expect(page.getByText("Authenticated", { exact: true }).first()).toBeVisible();
  await expect(
    page.getByText("Caller-declared", { exact: true }).first(),
  ).toBeVisible();
  await expect(page.getByText("Codex Desktop").first()).toBeVisible();
  await expect(page.getByText("request:browser-observability:amendment")).toBeVisible();
  await expectAccessible(page);
  await page.screenshot({
    path: resolve(screenshotDirectory, "workspace-audit-desktop-dark.png"),
    fullPage: true,
  });

  await page.getByLabel("Outcome").selectOption("denied");
  await page.getByLabel("Caller-declared agent").fill("Codex Desktop");
  await page.getByRole("button", { name: "Apply filters" }).click();
  await expect(page.getByText("1 audit events")).toBeVisible();
  await expect(page.getByText("AUTH_SCOPE_REQUIRED")).toBeVisible();
  const download = page.waitForEvent("download");
  await page.getByRole("button", { name: "Export current filters" }).click();
  const exported = await download;
  expect(exported.suggestedFilename()).toMatch(
    /^skillplane-audit-\d{4}-\d{2}-\d{2}\.csv$/u,
  );

  await page.getByRole("button", { name: "Reset" }).click();
  await page.goto(
    `${harness.origin}/${harness.workspaceSlug}/skills/${harness.skillSlug}`,
  );
  await page
    .getByRole("navigation", { name: "Skill" })
    .getByRole("link", {
      name: "Audit",
    })
    .click();
  await expect(page.getByRole("heading", { name: "Skill audit" })).toBeVisible();

  const viewerContext = await browser.newContext();
  await authenticate(viewerContext, "viewer");
  const viewerResponse = await viewerContext.request.get(
    `${harness.origin}/api/v1/audit/workspaces/${harness.workspaceId}`,
    { headers: { "x-skillplane-workspace-id": harness.workspaceId } },
  );
  expect(viewerResponse.status()).toBe(403);
  expect(await viewerResponse.text()).not.toContain("request:browser-observability");
  await viewerContext.close();
});

test("@analytics reveals chart and dimension values on focus and hover", async ({
  context,
  page,
}) => {
  await authenticate(context);
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto(`${harness.origin}/${harness.workspaceSlug}/analytics`);

  const chart = page.getByRole("group", { name: /^Successful retrievals per day/ });
  const firstDay = chart.locator(".bar-column").first();
  await expect(firstDay).toBeVisible();
  await page.getByRole("button", { name: "Refresh" }).focus();
  await page.keyboard.press("Tab");
  await expect(firstDay).toBeFocused();
  await expect(firstDay).toHaveAccessibleDescription(
    /^\d{4}-\d{2}-\d{2}: \d+ retrievals$/u,
  );
  const chartTooltip = chart.getByRole("tooltip");
  await expect(chartTooltip).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(chartTooltip).toBeHidden();
  await expect(firstDay).toBeFocused();

  const dimension = page
    .locator(".dimension-value")
    .filter({ hasText: "Codex Desktop" });
  await dimension.hover();
  const dimensionTooltip = dimension.getByRole("tooltip");
  await expect(dimensionTooltip).toHaveText("Codex Desktop");
  await dimensionTooltip.hover();
  await expect(dimensionTooltip).toBeVisible();
  await page.getByRole("heading", { name: "Workspace analytics" }).hover();
  await expect(dimensionTooltip).toBeHidden();
});

test("@audit preserves date constraints and request ID focus on mobile", async ({
  context,
  page,
}) => {
  await authenticate(context);
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto(`${harness.origin}/${harness.workspaceSlug}/audit`);

  const requestId = "request:browser-observability:amendment";
  const request = page
    .locator("code.request-id")
    .filter({ hasText: requestId })
    .locator("..");
  await expect(request).toBeVisible();
  await request.focus();
  const tooltip = request.getByRole("tooltip");
  await expect(tooltip).toHaveText(requestId);
  expect(
    await tooltip.evaluate((element) => {
      const { left, right } = element.getBoundingClientRect();
      return left > 0 && right < document.documentElement.clientWidth;
    }),
  ).toBe(true);
  await page.keyboard.press("Escape");
  await expect(tooltip).toBeHidden();
  await expect(request).toBeFocused();

  const from = page.getByLabel("From", { exact: true });
  const to = page.getByLabel("To", { exact: true });
  const initialFrom = await from.inputValue();
  const initialTo = await to.inputValue();
  const sameDay = page.waitForResponse((response) => {
    const url = new URL(response.url());
    return (
      url.pathname === `/api/v1/audit/workspaces/${harness.workspaceId}` &&
      url.searchParams.get("from") === initialTo &&
      url.searchParams.get("to") === initialTo
    );
  });
  await from.fill(initialTo);
  expect((await sameDay).ok()).toBe(true);

  await to.fill(initialFrom);
  await expect(from).toHaveAttribute("max", initialFrom);
  await expect(to).toHaveAttribute("min", initialTo);
  expect(
    await from.evaluate((input: HTMLInputElement) => input.validity.rangeOverflow),
  ).toBe(true);
  expect(
    await to.evaluate((input: HTMLInputElement) => input.validity.rangeUnderflow),
  ).toBe(true);
  await from.fill("");
  expect(
    await from.evaluate((input: HTMLInputElement) => input.validity.valueMissing),
  ).toBe(true);
});

test("@analytics Escape dismisses visible tooltips and remains available to the account menu", async ({
  context,
  page,
}) => {
  await authenticate(context);
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto(`${harness.origin}/${harness.workspaceSlug}/analytics`);

  const chart = page.getByRole("group", { name: /^Successful retrievals per day/ });
  const bars = chart.locator(".bar-column");
  await bars.first().focus();
  await bars.nth(1).hover();
  await expect(chart.getByRole("tooltip")).toHaveCount(2);
  await page.keyboard.press("Escape");
  await expect(chart.getByRole("tooltip")).toHaveCount(0);
  await expect(bars.first()).toBeFocused();

  const account = page.getByRole("button", { name: "Account", exact: true });
  await account.focus();
  await page.keyboard.press("Enter");
  const accountMenu = page.getByRole("menu", { name: "Account" });
  await expect(accountMenu).toBeVisible();
  await bars.first().hover();
  await expect(chart.getByRole("tooltip")).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(accountMenu).toBeHidden();
  await expect(chart.getByRole("tooltip")).toBeHidden();
  await expect(account).toBeFocused();
});

test("@analytics keeps the chart tooltip visible in a short viewport", async ({
  context,
  page,
}) => {
  await authenticate(context);
  await page.setViewportSize({ width: 390, height: 160 });
  await page.goto(`${harness.origin}/${harness.workspaceSlug}/analytics`);

  const bar = page.locator(".bar-column").first();
  await bar.focus();
  await bar.evaluate((element) =>
    window.scrollBy(0, element.getBoundingClientRect().top - 8),
  );
  const tooltip = bar.getByRole("tooltip");
  await expect(tooltip).toBeVisible();
  await expect
    .poll(() =>
      tooltip.evaluate((element) => {
        const { top, bottom } = element.getBoundingClientRect();
        return top >= 0 && bottom <= document.documentElement.clientHeight;
      }),
    )
    .toBe(true);
});

test("@audit anchors the desktop tooltip to the request ID row", async ({
  context,
  page,
}) => {
  await authenticate(context);
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto(`${harness.origin}/${harness.workspaceSlug}/audit`);

  const requestId = "request:browser-observability:amendment";
  const request = page.locator(".request-id-trigger").filter({ hasText: requestId });
  await expect(request).toHaveCSS("display", "block");
  await request.focus();
  await expect(request.getByRole("tooltip")).toHaveText(requestId);
});

test("@audit hides a focused request ID tooltip when its row scrolls out of view", async ({
  context,
  page,
}) => {
  await authenticate(context);
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto(`${harness.origin}/${harness.workspaceSlug}/audit`);

  const requestId = "request:browser-observability:amendment";
  const request = page.locator(".request-id-trigger").filter({ hasText: requestId });
  await request.focus();
  const tooltip = request.getByRole("tooltip");
  await expect(tooltip).toHaveText(requestId);

  const scrollTop = await page.evaluate(() => window.scrollY);
  await page.evaluate(() => window.scrollTo(0, document.documentElement.scrollHeight));
  await expect(tooltip).toBeHidden();
  await expect(request).toBeFocused();

  await page.evaluate((top) => window.scrollTo(0, top), scrollTop);
  await expect(tooltip).toHaveText(requestId);
  await expect(request).toBeFocused();
});

test("@audit keeps the mobile Account header clear of a focused request tooltip", async ({
  context,
  page,
}) => {
  await authenticate(context);
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto(`${harness.origin}/${harness.workspaceSlug}/audit`);

  const requestId = "request:browser-observability:amendment";
  const request = page.locator(".request-id-trigger").filter({ hasText: requestId });
  const account = page.getByRole("button", { name: "Account", exact: true });
  const header = page.locator("header").filter({ has: account });
  await request.focus();
  const tooltip = request.getByRole("tooltip");
  await expect(tooltip).toHaveText(requestId);

  const headerBottom = await header.evaluate(
    (element) => element.getBoundingClientRect().bottom,
  );
  await request.evaluate((element, bottom) => {
    window.scrollBy(0, element.getBoundingClientRect().top - bottom - 1);
  }, headerBottom);
  await expect
    .poll(() => tooltip.evaluate((element) => element.getBoundingClientRect().top))
    .toBeGreaterThanOrEqual(headerBottom);

  await request.evaluate((element, bottom) => {
    const { top, height } = element.getBoundingClientRect();
    window.scrollBy(0, top - (bottom - height) / 2);
  }, headerBottom);
  await expect
    .poll(() => request.evaluate((element) => element.getBoundingClientRect().bottom))
    .toBeLessThanOrEqual(headerBottom);
  await expect(tooltip).toBeHidden();
  await expect(request).toBeFocused();

  await account.click();
  await expect(page.getByRole("menu", { name: "Account" })).toBeVisible();
});
