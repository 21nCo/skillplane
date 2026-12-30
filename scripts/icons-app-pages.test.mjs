import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
// The package checks also run the existing IconFn output freshness assertion.
import { phosphorImports } from "./icons-packages.test.mjs";

const appRoutes = new URL("../app/src/routes/(app)/", import.meta.url);
const migratedRoutes = [
  "[workspaceSlug]/instructions/+page.svelte",
  "[workspaceSlug]/instructions/-/new/+page.svelte",
  "[workspaceSlug]/instructions/[instructionsSlug]/+layout.svelte",
  "[workspaceSlug]/instructions/[instructionsSlug]/edit/+page.svelte",
  "[workspaceSlug]/instructions/[instructionsSlug]/versions/[versionId]/+page.svelte",
  "[workspaceSlug]/skills/+page.svelte",
  "[workspaceSlug]/skills/new/+page.svelte",
  "account/connected-apps/+page.svelte",
  "settings/agents/+page.svelte",
  "settings/github/+page.svelte",
  "settings/members/+page.svelte",
  "workspaces/+page.svelte",
];

test("the migrated signed-in routes have no Phosphor imports", () => {
  const imports = migratedRoutes.flatMap((path) =>
    phosphorImports(path, readFileSync(new URL(path, appRoutes), "utf8")),
  );
  assert.deepEqual(imports, []);
});

test("the signed-in route check distinguishes escaped imports from comments", () => {
  const path = "Example.svelte";
  const escapedImport = String.raw`<script>import { HorseIcon } from "phosphor\u002dsvelte";</script>`;
  const comment = '<script>// import "phosphor-svelte";\n</script>';

  assert.deepEqual(phosphorImports(path, escapedImport), [
    "Example.svelte: phosphor-svelte",
  ]);
  assert.deepEqual(phosphorImports(path, comment), []);
});
