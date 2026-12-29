import { expect, test, type Page } from "@playwright/test";

const viewports = [
  { width: 390, height: 844 },
  { width: 768, height: 1024 },
  { width: 1440, height: 900 },
] as const;

async function captureStableRender(page: Page, state: string) {
  const options = { fullPage: true, animations: "disabled" } as const;
  const capture = await page.screenshot(options);
  const nextCapture = await page.screenshot(options);
  expect(nextCapture.equals(capture), `${state} is stable across captures`).toBe(true);
  return capture;
}

for (const theme of ["dark", "light"] as const) {
  for (const viewport of viewports) {
    test(`${theme} ${viewport.width}px component inventory`, async ({ page }) => {
      await page.setViewportSize(viewport);
      await page.emulateMedia({
        colorScheme: theme,
        reducedMotion: "reduce",
      });
      await page.goto(`/?theme=${theme}&density=compact`);
      await expect(page).toHaveScreenshot(`workbench-${theme}-${viewport.width}.png`, {
        fullPage: true,
      });
    });
  }
}

test("system light matches the explicit light palette without a theme attribute", async ({
  page,
}) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.emulateMedia({ colorScheme: "dark", reducedMotion: "reduce" });
  await page.goto("/?theme=light&density=compact");
  await expect(page.locator("html")).toHaveAttribute("data-theme", "light");
  const chosenLight = await captureStableRender(page, "chosen light");
  await page.emulateMedia({ colorScheme: "light" });
  await page.evaluate(() => document.documentElement.removeAttribute("data-theme"));
  await expect(page.locator("html")).not.toHaveAttribute("data-theme");
  const systemLight = await captureStableRender(page, "system light");
  expect(
    systemLight.equals(chosenLight),
    "the two light renders match pixel for pixel",
  ).toBe(true);
});

test("comfortable density and destructive confirmation", async ({ page }) => {
  await page.setViewportSize({ width: 768, height: 1024 });
  await page.goto("/?theme=light&density=comfortable");
  await page.getByRole("button", { name: "Archive", exact: true }).click();
  await expect(page.getByRole("dialog", { name: "Archive this skill?" })).toBeVisible();
  await expect(page).toHaveScreenshot("dialog-destructive-light-768.png", {
    fullPage: true,
  });
});
