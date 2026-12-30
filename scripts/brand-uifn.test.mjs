import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { BRAND_OUTPUTS, BRAND_VERSION } from "./brand.mjs";

test("pins brand v3 and imports the generated UIfn roles", () => {
  assert.equal(BRAND_VERSION, "v3");
  assert.deepEqual(BRAND_OUTPUTS["uifn.css"], ["packages/ui/src/brand/uifn.css"]);
  const tokens = readFileSync(
    new URL("../packages/ui/src/styles/tokens.css", import.meta.url),
    "utf8",
  ).replace(/\/\*[\s\S]*?\*\//gu, "");
  assert.match(tokens, /@import\s+["']\.\.\/brand\/uifn\.css["']\s*;/u);

  const legacyAliases = [...tokens.matchAll(/(--sp-[\w-]+)\s*:\s*([^;{}]+);/gu)]
    .filter(([, , value]) => /var\(\s*--skillplane-/u.test(value))
    .map(([, name, value]) => `${name}: ${value.trim()}`)
    .sort();
  assert.deepEqual(legacyAliases, [
    "--sp-color-danger-hover: var(--skillplane-ui-danger-hover)",
    "--sp-color-skeleton: var(--skillplane-ui-skeleton)",
    "--sp-font-size-1: var(--skillplane-font-size-1)",
    "--sp-font-size-6: var(--skillplane-font-size-6)",
    "--sp-font-size-7: var(--skillplane-font-size-7)",
    "--sp-weight-semibold: var(--skillplane-font-weight-semibold)",
  ]);
});
