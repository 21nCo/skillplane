import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

import { canonicalDocsUrl } from "../lib/canonical.mjs";

test("the docs index canonical is /docs with no trailing slash", () => {
  assert.equal(canonicalDocsUrl("/"), "https://skillplane.dev/docs");
  assert.equal(canonicalDocsUrl(""), "https://skillplane.dev/docs");
});

test("docs pages get a self-referencing canonical under /docs", () => {
  assert.equal(canonicalDocsUrl("/setup"), "https://skillplane.dev/docs/setup");
  assert.equal(
    canonicalDocsUrl("/guides/add-context"),
    "https://skillplane.dev/docs/guides/add-context",
  );
});

test("trailing slashes, queries and fragments are dropped", () => {
  assert.equal(canonicalDocsUrl("/setup/"), "https://skillplane.dev/docs/setup");
  assert.equal(
    canonicalDocsUrl("/setup?utm_source=x#install"),
    "https://skillplane.dev/docs/setup",
  );
});

test("the docs page metadata sets the canonical from the page URL", () => {
  const source = readFileSync(
    new URL("../app/(docs)/[[...slug]]/page.tsx", import.meta.url),
    "utf8",
  );
  assert.match(source, /alternates:\s*\{\s*canonical:\s*canonicalDocsUrl\(page\.url\)/);
});
