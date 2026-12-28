import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { compile, parse } from "svelte/compiler";
import ts from "typescript";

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

// TypeScript's import scanner reads the scripts as written, so type-only imports
// count, and the compiled component, so imports in template expressions count too.
// Computed specifiers are rejected for every source in icons-complete.test.mjs.
function phosphorImports(path, source) {
  const { instance, module } = parse(source, { filename: path, modern: true });
  const code = [instance, module]
    .filter(Boolean)
    .map(({ content }) => source.slice(content.start, content.end));
  code.push(compile(source, { filename: path }).js.code);
  const specifiers = code.flatMap((text) =>
    ts.preProcessFile(text, true, true).importedFiles.map(({ fileName }) => fileName),
  );
  return [...new Set(specifiers)]
    .filter((specifier) => /^phosphor-svelte(?:\/|$)/u.test(specifier))
    .map((specifier) => `${path}: ${specifier}`);
}

test("the migrated UI components and public pages have no Phosphor imports", () => {
  const imports = migratedSources.flatMap((path) =>
    phosphorImports(path, readFileSync(new URL(path, root), "utf8")),
  );
  assert.deepEqual(imports, []);
});

test("the import check covers scripts and template expressions", () => {
  for (const source of [
    '<script>import { HorseIcon } from "phosphor-svelte";</script>',
    '<script module>export { HorseIcon } from "phosphor-svelte";</script>',
    '<script lang="ts">import HorseIcon from "phosphor-svelte/lib/HorseIcon";</script>',
    '<script lang="ts">import type { HorseIcon } from "phosphor-svelte";</script>',
    '<script>const icons = require("phosphor-svelte");</script>',
    '{#await import("phosphor-svelte")}{/await}',
    "{#await import(`phosphor-svelte`)}{/await}",
    '<button onclick={() => import("phosphor-svelte/lib/HorseIcon")}>Load</button>',
  ]) {
    assert.notDeepEqual(phosphorImports("Example.svelte", source), [], source);
  }
  const unrelated = `<script>
    // import "phosphor-svelte";
    import Icon from "@skillplane/ui/icons";
    const name = "phosphor-svelte";
  </script>
  <p>phosphor-svelte</p>
  {#await import("./unrelated")}{/await}
  {#await import(\`./unrelated\`)}{/await}`;
  assert.deepEqual(phosphorImports("Example.svelte", unrelated), []);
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
