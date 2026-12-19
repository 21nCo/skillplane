import assert from "node:assert/strict";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { chromium } from "@playwright/test";
import { register } from "fumadocs-mdx/node";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";

test("the security docs render links to private reporting and the repository policy", async () => {
  register({
    configPath: fileURLToPath(new URL("../source.config.ts", import.meta.url)),
    outDir: fileURLToPath(new URL("../.source/security-docs-test", import.meta.url)),
    disableMetaFile: true,
    macro: false,
  });
  const { default: SecurityPage } = await import("../content/docs/security.mdx");
  const browser = await chromium.launch();
  try {
    const page = await browser.newPage();
    await page.setContent(renderToStaticMarkup(createElement(SecurityPage)));
    const links = new Set(
      await page
        .locator("a[href]")
        .evaluateAll((anchors) => anchors.map((anchor) => anchor.getAttribute("href"))),
    );
    for (const url of [
      "https://github.com/21nCo/skillplane/security/advisories/new",
      "mailto:security@21n.co",
      "https://github.com/21nCo/skillplane/security/policy",
    ]) {
      assert.ok(links.has(url), `Security docs must link to ${url}`);
    }
  } finally {
    await browser.close();
  }
});
