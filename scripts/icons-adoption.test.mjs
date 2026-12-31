import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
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
const frontmatterPath = requireDocs.resolve("fumadocs-core/content/md/frontmatter");
const { frontmatter } = await import(pathToFileURL(frontmatterPath));
const { parse: parseYaml } = createRequire(frontmatterPath)("yaml");

const root = fileURLToPath(new URL("../", import.meta.url));
const phosphorModule = /^phosphor-svelte(?:\/|$)/u;
const phosphorAlias = /^npm:phosphor-svelte(?:@|$)/u;
const phosphorResolution = /^phosphor-svelte@/u;
const dependencySections = ["dependencies", "devDependencies", "optionalDependencies", "peerDependencies"];

function gitFiles(...flags) {
  return execFileSync("git", ["ls-files", "-z", ...flags], { cwd: root, encoding: "utf8" })
    .split("\0")
    .filter((path) => path && lstatSync(join(root, path), { throwIfNoEntry: false })?.isFile());
}

const trackedFiles = new Set(gitFiles("--cached"));
const repositoryFiles = new Set([...trackedFiles, ...gitFiles("--others", "--exclude-standard")]);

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

async function phosphorImports(path, source, { allowIncomplete = false } = {}) {
  const specifiers = new Set();
  function addPhosphorSpecifier(specifier) {
    if (phosphorModule.test(specifier)) specifiers.add(specifier);
  }
  function scan(code, scriptKind) {
    walkModuleReferences(path, code, addPhosphorSpecifier, { includeTypes: true, scriptKind });
    scanJSDocImports(path, code, scriptKind, addPhosphorSpecifier);
  }

  if (path.endsWith(".svelte")) {
    try {
      const { instance, module } = parse(source, { filename: path, modern: true });
      for (const script of [instance, module]) {
        if (script) scan(source.slice(script.content.start, script.content.end), ts.ScriptKind.TS);
      }
      scan(compile(source, { filename: path }).js.code, ts.ScriptKind.JS);
    } catch (error) {
      if (!allowIncomplete || error?.name !== "CompileError") throw error;
    }
  } else if (path.endsWith(".mdx")) {
    let compiled;
    try {
      compiled = await compileMdx({ path, value: frontmatter(source).content });
    } catch (error) {
      if (
        allowIncomplete &&
        (error?.constructor?.name === "VFileMessage" || error?.name === "YAMLParseError")
      ) {
        return [];
      }
      throw error;
    }
    scan(String(compiled), ts.ScriptKind.JS);
  } else if (path.endsWith(".html")) {
    const document = await htmlParsers.html.parse(source, { parser: "html" });
    for (const script of htmlModuleScripts(document)) {
      const src = script.attrs.find(({ name }) => name === "src");
      if (src) {
        const specifier = src.value?.trim().split(/[?#]/u, 1)[0];
        if (phosphorModule.test(specifier)) {
          // Vite resolves a matching file beside the HTML before trying the package.
          const localFile = resolve(root, dirname(path), specifier);
          if (!statSync(localFile, { throwIfNoEntry: false })?.isFile()) {
            addPhosphorSpecifier(specifier);
          }
        }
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
  for (const path of repositoryFiles) {
    if (!/\.(?:html|mdx|svelte|[cm]?[jt]sx?)$/u.test(path)) continue;
    const source = readFileSync(join(root, path), "utf8");
    imports.push(...await phosphorImports(path, source, { allowIncomplete: !trackedFiles.has(path) }));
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

test("unfinished MDX drafts are tolerated until staged", async () => {
  const path = "docs/content/docs/draft.mdx";
  const options = { allowIncomplete: true };
  await assert.rejects(phosphorImports(path, "<Unfinished"), { source: "micromark-extension-mdx-jsx" });
  assert.deepEqual(await phosphorImports(path, "<Unfinished", options), []);
  const malformedFrontmatter = "---\ntitle: [\n---\n";
  await assert.rejects(phosphorImports(path, malformedFrontmatter), { name: "YAMLParseError" });
  assert.deepEqual(await phosphorImports(path, malformedFrontmatter, options), []);
  assert.deepEqual(
    await phosphorImports(path, 'import Icon from "phosphor-svelte";', options),
    [`${path}: phosphor-svelte`],
  );
});

test("unfinished Svelte drafts are tolerated until staged", async () => {
  const path = "examples/Draft.svelte";
  const options = { allowIncomplete: true };
  await assert.rejects(phosphorImports(path, "<section>"), { name: "CompileError" });
  assert.deepEqual(await phosphorImports(path, "<section>", options), []);
  const source = '<script>import Icon from "phosphor-svelte";</script><Icon />';
  assert.deepEqual(await phosphorImports(path, source, options), [`${path}: phosphor-svelte`]);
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

test("an HTML module URL can refer to a local script with the retired package's name", async (context) => {
  const directory = mkdtempSync(join(tmpdir(), "skillplane-icon-adoption-"));
  context.after(() => rmSync(directory, { recursive: true, force: true }));
  mkdirSync(join(directory, "phosphor-svelte"));
  writeFileSync(join(directory, "phosphor-svelte", "demo.js"), "export default 1;");
  const path = join(directory, "index.html");
  const local = '<script type="module" src="phosphor-svelte/demo.js?v=1"></script>';
  const missing = '<script type="module" src="phosphor-svelte/missing.js"></script>';
  assert.deepEqual(await phosphorImports(path, local), []);
  assert.deepEqual(await phosphorImports(path, missing), [`${path}: phosphor-svelte/missing.js`]);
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

function hasPhosphorDependency(manifest) {
  return dependencySections.some((section) =>
    Object.entries(manifest[section] ?? {}).some(([name, specifier]) =>
      name === "phosphor-svelte" || phosphorAlias.test(specifier),
    ),
  ) || [manifest.bundleDependencies, manifest.bundledDependencies].some((names) =>
    Array.isArray(names) && names.includes("phosphor-svelte"),
  );
}

function parseManifest(source, allowIncomplete = false) {
  try {
    return JSON.parse(source);
  } catch (error) {
    if (!allowIncomplete || !(error instanceof SyntaxError)) throw error;
    return {};
  }
}

function hasPhosphorYamlDependency(source) {
  const data = parseYaml(source) ?? {};
  const importers = Object.values(data.importers ?? {});
  const snapshots = Object.values(data.snapshots ?? {});
  const extensions = Object.values(data.packageExtensions ?? {});
  const dependencyMaps = [
    data.catalog,
    ...Object.values(data.catalogs ?? {}),
    ...[...importers, ...snapshots, ...extensions].flatMap((entry) =>
      dependencySections.map((section) => entry[section]),
    ),
  ];
  return dependencyMaps.some((entries) =>
    Object.entries(entries ?? {}).some(([name, entry]) =>
      name === "phosphor-svelte" ||
      phosphorAlias.test(entry?.specifier ?? entry) ||
      phosphorResolution.test(entry?.version ?? entry),
    ),
  ) || Object.entries(data.overrides ?? {}).some(([selector, specifier]) =>
    selector.split(">").some((name) => name === "phosphor-svelte" || phosphorResolution.test(name)) ||
    phosphorAlias.test(specifier),
  ) || [data.packages, data.snapshots].some((entries) =>
    Object.keys(entries ?? {}).some((name) => phosphorResolution.test(name)),
  );
}

test("the manifest check reads dependencies and ignores descriptive text", () => {
  assert.equal(hasPhosphorDependency({ description: "Moved off phosphor-svelte" }), false);
  assert.equal(hasPhosphorDependency({ optionalDependencies: { "phosphor-svelte": "catalog:" } }), true);
  assert.equal(hasPhosphorDependency({ dependencies: { icons: "npm:phosphor-svelte@3.1.0" } }), true);
  assert.equal(hasPhosphorDependency({ bundledDependencies: ["phosphor-svelte"] }), true);
});

test("unfinished package manifest drafts are tolerated until staged", () => {
  assert.throws(() => parseManifest("{"), SyntaxError);
  assert.equal(hasPhosphorDependency(parseManifest("{", true)), false);
  const source = '{"dependencies":{"icons":"npm:phosphor-svelte@3.1.0"}}';
  assert.equal(hasPhosphorDependency(parseManifest(source, true)), true);
});

test("the pnpm dependency check ignores comments and detects declarations and resolutions", () => {
  assert.equal(hasPhosphorYamlDependency("# Removed phosphor-svelte\n"), false);
  assert.equal(hasPhosphorYamlDependency("catalog: {} # Removed phosphor-svelte\n"), false);
  for (const yaml of [
    'catalogs: {legacy: {"phosphor-svelte": "3.1.0"}}',
    'catalog: {icons: "npm:phosphor-svelte@3.1.0"}',
    'importers: {app: {dependencies: {icons: {version: "phosphor-svelte@3.1.0"}}}}',
    'packageExtensions: {"consumer@*": {dependencies: {"phosphor-svelte": "3.1.0"}}}',
    'packages: {"phosphor-svelte@3.1.0": {}}',
    'snapshots: {"phosphor-svelte@3.1.0": {}}',
  ]) {
    assert.equal(hasPhosphorYamlDependency(yaml), true, yaml);
  }
});

test("no workspace manifest, catalog, or lockfile depends on phosphor-svelte", () => {
  const dependencies = [...repositoryFiles].filter((path) =>
    /(?:^|\/)package\.json$/u.test(path) &&
    hasPhosphorDependency(parseManifest(readFileSync(join(root, path), "utf8"), !trackedFiles.has(path))),
  );
  for (const path of ["pnpm-workspace.yaml", "pnpm-lock.yaml"]) {
    if (hasPhosphorYamlDependency(readFileSync(join(root, path), "utf8"))) dependencies.push(path);
  }
  assert.deepEqual(dependencies.sort(), []);
});
