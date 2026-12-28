import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { parse } from "svelte/compiler";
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

test("the migrated UI components and public pages have no Phosphor imports", () => {
  const legacyImports = [];
  for (const path of migratedSources) {
    const source = readFileSync(new URL(path, root), "utf8");
    const { instance, module } = parse(source, { filename: path, modern: true });
    for (const script of [instance, module]) {
      if (!script) continue;
      const { start, end } = script.content;
      const { importedFiles } = ts.preProcessFile(source.slice(start, end), true, true);
      for (const { fileName } of importedFiles) {
        if (/^phosphor-svelte(?:\/|$)/u.test(fileName)) {
          legacyImports.push(`${path}: ${fileName}`);
        }
      }
    }
  }
  assert.deepEqual(legacyImports, []);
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
