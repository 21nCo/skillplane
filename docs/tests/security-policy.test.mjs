import assert from "node:assert/strict";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { register } from "fumadocs-mdx/node";
import htmlParser from "next/dist/compiled/node-html-parser/index.js";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";

test("the rendered security docs link to private reporting and the repository policy", async () => {
  register({
    configPath: fileURLToPath(new URL("../source.config.ts", import.meta.url)),
    outDir: fileURLToPath(new URL("../.source/policy-test", import.meta.url)),
    disableMetaFile: true,
    macro: false,
  });
  const { default: SecurityPage } = await import("../content/docs/security.mdx");
  const document = htmlParser.parse(renderToStaticMarkup(createElement(SecurityPage)));
  const links = new Set(
    document.querySelectorAll("a[href]").map((anchor) => anchor.getAttribute("href")),
  );
  for (const url of [
    "https://github.com/21nCo/skillplane/security/advisories/new",
    "mailto:security@21n.co",
    "https://github.com/21nCo/skillplane/security/policy",
  ]) {
    assert.ok(links.has(url), `Security docs must link to ${url}`);
  }
});
