import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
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

async function phosphorImports(path, source) {
  const specifiers = new Set();
  function scan(code, scriptKind) {
    walkModuleReferences(path, code, (specifier) => {
      if (phosphorModule.test(specifier)) specifiers.add(specifier);
    }, { includeTypes: true, scriptKind });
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
  } else {
    scan(source);
  }
  return [...specifiers].map((specifier) => `${path}: ${specifier}`);
}

test("no repository source imports phosphor-svelte", async () => {
  const imports = [];
  for (const path of repositoryFiles()) {
    if (!/\.(?:mdx|svelte|[cm]?[jt]sx?)$/u.test(path)) continue;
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
