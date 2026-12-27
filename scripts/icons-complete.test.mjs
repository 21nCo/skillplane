import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readdirSync, readFileSync } from "node:fs";
import { join, sep } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { parse } from "svelte/compiler";
import ts from "typescript";

const root = fileURLToPath(new URL("..", import.meta.url));
const read = (path) => readFileSync(join(root, path), "utf8");
const weights = new Set(["thin", "light", "regular", "bold", "fill", "duotone"]);
const phosphorImport = /^phosphor-svelte(?:\/|$)/u;

// These sources pass icon components through data. Read their weights from
// the renderer so a change to the rendered weight also changes the required pair.
const commandIcon = {
  tag: "command.icon",
  path: "packages/ui/src/components/CommandMenu.svelte",
};
const indirectRenderers = new Map([
  ["app/src/lib/analytics/AnalyticsDashboard.svelte", { tag: "group.icon" }],
  ["app/src/lib/layout/Sidebar.svelte", { tag: "item.icon" }],
  ["app/src/lib/layout/AppShell.svelte", commandIcon],
  ["packages/ui/src/workbench/Workbench.svelte", commandIcon],
]);

function* nodes(value) {
  if (!value || typeof value !== "object") return;
  if (value.type) yield value;
  // Import bindings and type queries are declarations or type-only references.
  if (value.type === "ImportDeclaration" || value.type === "TSTypeQuery") return;
  for (const child of Object.values(value)) yield* nodes(child);
}

function weightOf(component, path) {
  const location = `${path}: <${component.name}>`;
  assert.ok(
    !component.attributes.some(({ type }) => type === "SpreadAttribute"),
    `${location} may get its icon weight from spread props`,
  );
  const attribute = component.attributes.find(
    ({ type, name }) => type === "Attribute" && name === "weight",
  );
  if (!attribute) return "regular";

  const parts = Array.isArray(attribute.value) ? attribute.value : [attribute.value];
  const [part] = parts;
  const weight = part?.type === "Text" ? part.data : part?.expression?.value;
  assert.ok(
    parts.length === 1 && weights.has(weight),
    `${location} has an unknown icon weight`,
  );
  return weight;
}

function iconId(exportName, weight) {
  const name = exportName
    .replace(/Icon$/u, "")
    .replace(/([A-Z])([A-Z][a-z])/gu, "$1-$2")
    .replace(/([a-z\d])([A-Z])/gu, "$1-$2")
    .toLowerCase();
  return weight === "regular" ? `ph:${name}` : `ph:${name}-${weight}`;
}

function checkDynamicImport(path, specifier) {
  assert.equal(
    typeof specifier,
    "string",
    `${path}: use a literal dynamic import specifier so Phosphor usage can be checked`,
  );
  assert.ok(
    !phosphorImport.test(specifier),
    `${path}: use static named imports from phosphor-svelte instead of a dynamic import`,
  );
}

function renderedIcons(path, ast) {
  const imports = new Map();
  for (const script of [ast.instance, ast.module]) {
    for (const statement of script?.content.body ?? []) {
      const source = statement.source?.value;
      if (!phosphorImport.test(source)) continue;
      assert.equal(
        statement.type,
        "ImportDeclaration",
        `${path}: import icons directly from phosphor-svelte instead of re-exporting them`,
      );
      assert.equal(
        source,
        "phosphor-svelte",
        `${path}: use named imports from phosphor-svelte instead of a subpath`,
      );
      if (statement.importKind === "type") continue;
      for (const specifier of statement.specifiers) {
        if (specifier.importKind === "type") continue;
        assert.equal(
          specifier.type,
          "ImportSpecifier",
          `${path}: use named Phosphor imports`,
        );
        imports.set(specifier.local.name, specifier.imported.name);
      }
    }
  }

  const pairs = new Set();
  const indirectReferences = new Set();
  for (const node of nodes(ast)) {
    if (node.type === "ImportExpression") {
      const source = node.source;
      const specifier =
        source.type === "TemplateLiteral" && source.expressions.length === 0
          ? source.quasis[0].value.cooked
          : source.value;
      checkDynamicImport(path, specifier);
    }
    if (node.type === "Component" && imports.has(node.name)) {
      pairs.add(iconId(imports.get(node.name), weightOf(node, path)));
    }
    if (
      node.type === "Property" &&
      !node.computed &&
      node.key.name === "icon" &&
      node.value.type === "Identifier" &&
      imports.has(node.value.name)
    ) {
      indirectReferences.add(node.value);
    }
  }

  if (indirectReferences.size > 0) {
    const renderer = indirectRenderers.get(path);
    assert.ok(renderer, `${path}: declare where its icon data is rendered`);
    const renderPath = renderer.path ?? path;
    const fragment = renderer.path
      ? parse(read(renderPath), { modern: true }).fragment
      : ast.fragment;
    const components = [...nodes(fragment)].filter(
      ({ type, name }) => type === "Component" && name === renderer.tag,
    );
    assert.ok(components.length, `${renderPath}: cannot find <${renderer.tag}>`);
    for (const component of components) {
      const weight = weightOf(component, renderPath);
      for (const { name } of indirectReferences)
        pairs.add(iconId(imports.get(name), weight));
    }
  }

  for (const node of nodes(ast)) {
    if (node.type === "Identifier" && imports.has(node.name)) {
      assert.ok(
        indirectReferences.has(node),
        `${path}: cannot resolve how ${node.name} is rendered`,
      );
    }
  }
  return pairs;
}

function isCommonJsRequire(callee) {
  if (ts.isIdentifier(callee)) return callee.text === "require";
  if (!ts.isPropertyAccessExpression(callee) && !ts.isElementAccessExpression(callee)) {
    return false;
  }
  if (!ts.isIdentifier(callee.expression) || callee.expression.text !== "module") {
    return false;
  }
  if (ts.isPropertyAccessExpression(callee)) return callee.name.text === "require";
  return (
    ts.isStringLiteralLike(callee.argumentExpression) &&
    callee.argumentExpression.text === "require"
  );
}

function iconsInSource(path, source) {
  if (path.endsWith(".svelte")) return renderedIcons(path, parse(source, { modern: true }));

  const file = ts.createSourceFile(path, source, ts.ScriptTarget.Latest);
  function checkModuleReference(node) {
    let specifier;
    if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) {
      specifier = node.moduleSpecifier;
    } else if (ts.isExternalModuleReference(node)) {
      specifier = node.expression;
    } else if (ts.isCallExpression(node)) {
      if (node.expression.kind === ts.SyntaxKind.ImportKeyword) {
        const argument = node.arguments[0];
        checkDynamicImport(path, argument && ts.isStringLiteralLike(argument) ? argument.text : undefined);
      } else if (isCommonJsRequire(node.expression)) {
        specifier = node.arguments[0];
      }
    }
    if (specifier && ts.isStringLiteralLike(specifier)) {
      assert.ok(
        !phosphorImport.test(specifier.text),
        `${path}: cannot resolve Phosphor usage outside Svelte`,
      );
    }
    ts.forEachChild(node, checkModuleReference);
  }
  checkModuleReference(file);
  return [];
}

test("the IconFn config includes every Phosphor icon and weight in use", () => {
  const configured = new Set(JSON.parse(read("iconfn.config.json")).icons);
  const missing = new Map();

  for (const directory of ["app/src", "packages/ui/src"]) {
    for (const file of readdirSync(join(root, directory), { recursive: true })) {
      if (!/\.(?:svelte|[cm]?[jt]sx?)$/u.test(file)) continue;
      const path = `${directory}/${file.replaceAll(sep, "/")}`;
      for (const id of iconsInSource(path, read(path))) {
        if (!configured.has(id) && !missing.has(id)) missing.set(id, path);
      }
    }
  }

  assert.deepEqual(
    [...missing].sort().map(([id, path]) => `${id} (${path})`),
    [],
    "Add the missing Phosphor pairs to iconfn.config.json and regenerate the sprite",
  );
});

test("the coverage check reads decoded Svelte module specifiers", () => {
  const source = String.raw`<script>import { HorseIcon } from "phosphor\u002dsvelte";</script>
    <HorseIcon weight="duotone" />`;
  assert.deepEqual([...iconsInSource("Example.svelte", source)], ["ph:horse-duotone"]);
});

test("the coverage check rejects unresolved and Phosphor dynamic imports", () => {
  for (const [expression, diagnostic] of [
    ['"phosphor-svelte"', /use static named imports from phosphor-svelte/u],
    ['`phosphor-svelte/HorseIcon`', /use static named imports from phosphor-svelte/u],
    ['`phosphor-svelte/${icon}`', /use a literal dynamic import specifier/u],
    ['"phosphor-" + "svelte"', /use a literal dynamic import specifier/u],
    ["pkg", /use a literal dynamic import specifier/u],
  ]) {
    const script = `const pkg = "phosphor-svelte"; const icon = "HorseIcon"; import(${expression});`;
    assert.throws(() => iconsInSource("Example.svelte", `<script>${script}</script>`), diagnostic);
    assert.throws(() => iconsInSource("example.ts", script), diagnostic);
  }
  const unrelated = 'import("./unrelated");';
  assert.deepEqual([...iconsInSource("Example.svelte", `<script>${unrelated}</script>`)], []);
  assert.deepEqual(iconsInSource("example.ts", unrelated), []);
});

test("the coverage check distinguishes non-Svelte module references from mentions", () => {
  const path = "example.ts";
  assert.deepEqual(iconsInSource(path, '// import "phosphor-svelte";\nconst name = "phosphor-svelte";'), []);
  for (const source of [
    String.raw`import { HorseIcon } from "phosphor\u002dsvelte";`,
    'export { HorseIcon } from "phosphor-svelte";',
    'import icons = require("phosphor-svelte");',
    'const icons = require("phosphor-svelte");',
  ]) {
    assert.throws(() => iconsInSource(path, source), /cannot resolve Phosphor usage outside Svelte/u);
  }
});

test("the coverage check rejects literal Phosphor loads through module.require", () => {
  const path = "example.cts";
  assert.deepEqual(iconsInSource(path, 'module.require("./unrelated");'), []);
  for (const source of [
    'exports.HorseIcon = module.require("phosphor-svelte").HorseIcon;',
    'module["require"]("phosphor-svelte/lib/HorseIcon");',
  ]) {
    assert.throws(
      () => iconsInSource(path, source),
      /example\.cts: cannot resolve Phosphor usage outside Svelte/u,
      source,
    );
  }
});

test("the coverage check rejects Phosphor re-exports", () => {
  const path = "app/src/PhosphorReexports.svelte";
  for (const reexport of [
    'export { HorseIcon } from "phosphor-svelte";',
    'export * from "phosphor-svelte";',
    'export { default as HorseIcon } from "phosphor-svelte/lib/HorseIcon";',
  ]) {
    const ast = parse(`<script module>${reexport}</script>`, { modern: true });
    assert.throws(
      () => renderedIcons(path, ast),
      /PhosphorReexports\.svelte: import icons directly from phosphor-svelte instead of re-exporting them/u,
      reexport,
    );
  }
});

test("IconFn output is current", () => {
  const result = spawnSync(
    process.execPath,
    [join(root, "node_modules/@iconfn/cli/dist/cli.js"), "generate", "--check"],
    { cwd: root, encoding: "utf8", timeout: 30_000 },
  );
  assert.ifError(result.error);
  assert.equal(result.status, 0, `${result.stdout}${result.stderr}`);
});
