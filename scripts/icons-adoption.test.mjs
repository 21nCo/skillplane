import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parsers as htmlParsers } from "prettier/plugins/html";
import { compile, parse } from "svelte/compiler";
import ts from "typescript";
import { walkModuleReferences } from "./icons-complete.test.mjs";
import "./icons-packages.test.mjs";

// Use the compiler already installed by the docs workspace.
const requireDocs = createRequire(new URL("../docs/package.json", import.meta.url));
const requireFumadocs = createRequire(requireDocs.resolve("fumadocs-mdx"));
const { compile: compileMdx } = await import(pathToFileURL(requireFumadocs.resolve("@mdx-js/mdx")));
const { frontmatter } = await import(
  pathToFileURL(requireDocs.resolve("fumadocs-core/content/md/frontmatter"))
);

const root = fileURLToPath(new URL("../", import.meta.url));
const ignoredDirectories = new Set([
  ".git", ".next", ".open-next", ".output", ".pnpm-store", ".source", ".svelte-kit",
  ".turbo", ".vercel", ".wrangler", "blob-report", "build", "coverage", "dist",
  "dist-worker", "node_modules", "playwright-report", "test-results",
]);
const phosphorModule = /^phosphor-svelte(?:\/|$)/u;

function* repositoryFiles(directory = "") {
  for (const entry of readdirSync(join(root, directory), { withFileTypes: true })) {
    const path = join(directory, entry.name);
    if (entry.isDirectory() && !ignoredDirectories.has(entry.name)) {
      if (!entry.name.startsWith("dist-topology-")) yield* repositoryFiles(path);
    } else if (entry.isFile()) {
      yield path;
    }
  }
}

function* htmlModuleScripts(node) {
  if (node.name === "script") {
    const type = node.attrs.find(({ name }) => name === "type")?.value;
    if (type?.trim().toLowerCase() === "module") yield node;
    return;
  }
  for (const child of node.children ?? []) yield* htmlModuleScripts(child);
}

function scanJSDocImports(path, source, scriptKind, onReference) {
  if (!source.includes("/**")) return;
  const file = ts.createSourceFile(path, source, {
    languageVersion: ts.ScriptTarget.Latest,
    jsDocParsingMode: ts.JSDocParsingMode.ParseAll,
  }, false, scriptKind);

  function visitJSDoc(node) {
    let specifier;
    if (ts.isJSDocImportTag(node)) {
      specifier = node.moduleSpecifier;
    } else if (ts.isImportTypeNode(node) && ts.isLiteralTypeNode(node.argument)) {
      specifier = node.argument.literal;
    }
    if (specifier && ts.isStringLiteralLike(specifier)) onReference(specifier.text);
    ts.forEachChild(node, visitJSDoc);
  }

  function visit(node) {
    // TypeScript keeps JSDoc outside the children visited by forEachChild.
    for (const doc of node.jsDoc ?? []) visitJSDoc(doc);
    ts.forEachChild(node, visit);
  }
  visit(file);
}

async function phosphorImports(path, source) {
  const specifiers = new Set();
  function addPhosphorSpecifier(specifier) {
    if (phosphorModule.test(specifier)) specifiers.add(specifier);
  }
  function scan(code, scriptKind) {
    walkModuleReferences(path, code, addPhosphorSpecifier, { includeTypes: true, scriptKind });
    scanJSDocImports(path, code, scriptKind, addPhosphorSpecifier);
  }

  if (path.endsWith(".svelte")) {
    const { instance, module } = parse(source, { filename: path, modern: true });
    for (const script of [instance, module]) {
      if (script) scan(source.slice(script.content.start, script.content.end), ts.ScriptKind.TS);
    }
    scan(compile(source, { filename: path }).js.code, ts.ScriptKind.JS);
  } else if (path.endsWith(".mdx")) {
    const compiled = await compileMdx({ path, value: frontmatter(source).content });
    scan(String(compiled), ts.ScriptKind.JS);
  } else if (path.endsWith(".html")) {
    const document = await htmlParsers.html.parse(source, { parser: "html" });
    for (const script of htmlModuleScripts(document)) {
      const src = script.attrs.find(({ name }) => name === "src");
      if (src) {
        addPhosphorSpecifier(src.value?.trim());
      } else {
        scan(script.children.map(({ value }) => value).join(""), ts.ScriptKind.JS);
      }
    }
  } else {
    scan(source);
  }
  return [...specifiers].map((specifier) => `${path}: ${specifier}`);
}

test("no repository source imports phosphor-svelte", async () => {
  const imports = [];
  for (const path of repositoryFiles()) {
    if (!/\.(?:html|mdx|svelte|[cm]?[jt]sx?)$/u.test(path)) continue;
    const source = readFileSync(join(root, path), "utf8");
    imports.push(...await phosphorImports(path, source));
  }
  assert.deepEqual(imports.sort(), []);
});

test("the adoption check covers literal loads and erased types", async () => {
  for (const [path, source] of [
    ["scripts/example.cjs", 'module["require"]("phosphor-svelte");'],
    ["scripts/example.ts", 'import type { HorseIcon } from "phosphor-svelte";'],
    ["scripts/example.ts", 'type Icons = typeof import("phosphor-svelte");'],
    ["Example.svelte", '<script lang="ts">import type { HorseIcon } from "phosphor-svelte";</script>'],
    ["Example.svelte", '<script>module["require"]("phosphor-svelte");</script>'],
    ["Example.svelte", '{#await import("phosphor-svelte")}{/await}'],
  ]) {
    assert.deepEqual(await phosphorImports(path, source), [`${path}: phosphor-svelte`]);
  }
});

test("the adoption check scans compiled MDX and ignores code examples", async () => {
  const path = "docs/content/docs/example.mdx";
  const example = '~~~js\nimport Icon from "phosphor-svelte";\n~~~';
  const source = `---\ntitle: Example\n---\n\nimport Icon from "phosphor-svelte";\n\n${example}`;
  assert.deepEqual(await phosphorImports(path, source), [`${path}: phosphor-svelte`]);
  assert.deepEqual(await phosphorImports(path, example), []);
});

test("the adoption check scans HTML module scripts and ignores comments and data scripts", async () => {
  const path = "packages/ui/example.html";
  const inline = '<SCRIPT TYPE=module>import Icon from "phosphor-svelte";</SCRIPT>';
  const external = '<script type="module" src="phosphor-svelte"></script>';
  const examples = `<!-- ${inline} -->
    <script type="application/json">{"example":"import('phosphor-svelte')"}</script>`;
  assert.deepEqual(await phosphorImports(path, inline), [`${path}: phosphor-svelte`]);
  assert.deepEqual(await phosphorImports(path, external), [`${path}: phosphor-svelte`]);
  assert.deepEqual(await phosphorImports(path, examples), []);
});

test("the adoption check scans JSDoc type imports and ignores prose examples", async () => {
  const path = "scripts/example.mjs";
  const annotation = '/** @type {typeof import("phosphor-svelte")} */\nlet icons;';
  const importTag = '/** @import { HorseIcon } from "phosphor-svelte" */';
  const example = '/** Example: import("phosphor-svelte") */\nlet icons;';
  assert.deepEqual(await phosphorImports(path, annotation), [`${path}: phosphor-svelte`]);
  assert.deepEqual(await phosphorImports(path, importTag), [`${path}: phosphor-svelte`]);
  assert.deepEqual(await phosphorImports(path, example), []);
});

test("no workspace manifest, catalog, or lockfile depends on phosphor-svelte", () => {
  const metadata = [...repositoryFiles()].filter((path) =>
    /(?:^|\/)package\.json$/u.test(path),
  );
  metadata.push("pnpm-workspace.yaml", "pnpm-lock.yaml");
  const dependencies = metadata.filter((path) =>
    /\bphosphor-svelte\b/u.test(readFileSync(join(root, path), "utf8")),
  );
  assert.deepEqual(dependencies.sort(), []);
});
