import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { parse } from "svelte/compiler";

const root = new URL("../", import.meta.url);
const components = [
  "CommandMenu",
  "DataTable",
  "Dialog",
  "Dropdown",
  "EmptyState",
  "ErrorState",
  "Select",
  "Toast",
];
const publicRoutes = [
  "sign-in",
  "verify",
  "invitations/[token]",
  "oauth/consent",
  "skills/[workspaceSlug]/[skillSlug]",
];
const migratedSources = [
  ...components.map((name) => `packages/ui/src/components/${name}.svelte`),
  "packages/ui/src/workbench/Workbench.svelte",
  ...publicRoutes.map((route) => `app/src/routes/${route}/+page.svelte`),
];

// Migrated files need no Phosphor reference of any kind, so every string in the
// scripts and the template counts, whichever syntax would load it.
function phosphorReferences(path, source) {
  const found = [];
  function visit(node) {
    if (!node || typeof node !== "object") return;
    const text = node.type === "TemplateElement" ? node.value.cooked : node.value;
    if (
      (node.type === "Literal" || node.type === "TemplateElement") &&
      /^phosphor-svelte(?:\/|$)/u.test(text)
    ) {
      found.push(`${path}: ${text}`);
    }
    if (node.type === "ImportExpression" && node.source.type !== "Literal") {
      found.push(`${path}: dynamic import without a string literal`);
    }
    Object.values(node).forEach(visit);
  }
  visit(parse(source, { filename: path, modern: true }));
  return found;
}

test("the migrated UI components and public pages have no Phosphor imports", () => {
  const references = migratedSources.flatMap((path) =>
    phosphorReferences(path, readFileSync(new URL(path, root), "utf8")),
  );
  assert.deepEqual(references, []);
});

test("the import check covers scripts and template expressions", () => {
  for (const source of [
    '<script>import { HorseIcon } from "phosphor-svelte";</script>',
    '<script module>export { HorseIcon } from "phosphor-svelte";</script>',
    '<script lang="ts">import HorseIcon from "phosphor-svelte/lib/HorseIcon";</script>',
    '<script>const icons = require("phosphor-svelte");</script>',
    '{#await import("phosphor-svelte")}{/await}',
    "{#await import(`phosphor-svelte`)}{/await}",
    '{#await import("phosphor-" + "svelte")}{/await}',
    '<button onclick={() => import("phosphor-svelte/lib/HorseIcon")}>Load</button>',
  ]) {
    assert.notDeepEqual(phosphorReferences("Example.svelte", source), [], source);
  }
  const unrelated = `<script>
    // import "phosphor-svelte";
    import Icon from "@skillplane/ui/icons";
  </script>
  <p>phosphor-svelte</p>
  {#await import("./unrelated")}{/await}`;
  assert.deepEqual(phosphorReferences("Example.svelte", unrelated), []);
});

test("the IconFn sprite and generated sources are current", () => {
  const result = spawnSync(
    process.execPath,
    ["node_modules/@iconfn/cli/dist/cli.js", "generate", "--check"],
    { cwd: root, encoding: "utf8", timeout: 30_000 },
  );
  assert.ifError(result.error);
  assert.equal(result.status, 0, `${result.stdout}${result.stderr}`);
});
