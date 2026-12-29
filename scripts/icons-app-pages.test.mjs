import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
// Includes the existing assertion that the IconFn output is current.
import "./icons-complete.test.mjs";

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

test("the migrated signed-in routes do not mention phosphor-svelte", () => {
  const offenders = migratedRoutes.filter((path) =>
    readFileSync(new URL(path, appRoutes), "utf8").includes("phosphor-svelte"),
  );
  assert.deepEqual(offenders, []);
});
