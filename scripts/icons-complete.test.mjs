import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readdirSync, readFileSync } from "node:fs";
import { join, sep } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { parse } from "svelte/compiler";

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
      assert.ok(
        !phosphorImport.test(specifier),
        `${path}: use static named imports from phosphor-svelte instead of a dynamic import`,
      );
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

test("the IconFn config includes every Phosphor icon and weight in use", () => {
  const configured = new Set(JSON.parse(read("iconfn.config.json")).icons);
  const missing = new Map();

  for (const directory of ["app/src", "packages/ui/src"]) {
    for (const file of readdirSync(join(root, directory), { recursive: true })) {
      if (!/\.(?:svelte|[cm]?[jt]sx?)$/u.test(file)) continue;
      const path = `${directory}/${file.replaceAll(sep, "/")}`;
      const source = read(path);
      if (!/["'`]phosphor-svelte["'`/]/u.test(source)) continue;
      assert.ok(
        file.endsWith(".svelte"),
        `${path}: cannot resolve Phosphor usage outside Svelte`,
      );
      for (const id of renderedIcons(path, parse(source, { modern: true }))) {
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
