#!/usr/bin/env node

import { readFile, readdir } from "node:fs/promises";
import { extname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parse } from "svelte/compiler";
import ts from "typescript";

const repoRoot = resolve(fileURLToPath(new URL("..", import.meta.url)));
const roots = ["app/src", "packages/ui/src"];
const allowedColorFile = "packages/ui/src/styles/tokens.css";
// Written by scripts/brand.mjs from the pinned Skillplane brand version (git-ignored): the brand's own colours.
const brandFolder = "packages/ui/src/brand/";
const sourceExtensions = new Set([".css", ".svelte", ".ts"]);
const rawColorPattern =
  /(?:^|[\s:(,])(?:#[\da-f]{3}(?:[\da-f]{3})?(?:[\da-f]{2})?|(?:rgb|hsl|oklch|lab|lch)\()/giu;
const disallowedIconImportPattern =
  /from\s+["'](?:lucide[^"']*|@heroicons[^"']*|react-icons[^"']*|@tabler\/icons[^"']*)["']/gu;
const retiredIconModule = /^phosphor-svelte(?:\/|$)/u;
const rawNamedColorPattern =
  /(?:^|[;{\s])(?:color|background|background-color|border-color):\s*(?:white|black)\b/giu;

async function walk(path) {
  const output = [];
  for (const entry of await readdir(path, { withFileTypes: true })) {
    const child = join(path, entry.name);
    if (entry.isDirectory()) output.push(...(await walk(child)));
    else if (entry.isFile() && sourceExtensions.has(extname(entry.name)))
      output.push(child);
  }
  return output;
}

function lineFor(content, index) {
  return content.slice(0, index).split("\n").length;
}

function* templateImportSpecifiers(node) {
  if (!node || typeof node !== "object") return;
  if (node.type === "ImportExpression") {
    const source = node.source;
    const name = source.type === "TemplateLiteral" && source.expressions.length === 0
      ? source.quasis[0].value.cooked
      : source.value;
    if (typeof name === "string" && retiredIconModule.test(name)) yield source;
  }
  for (const child of Object.values(node)) yield* templateImportSpecifiers(child);
}

function retiredIconImports(path, content) {
  const extension = extname(path);
  // Quoted module specifiers can also spell the package name with escapes.
  if (![".svelte", ".ts"].includes(extension) || !/phosphor-svelte|\\/u.test(content)) return [];

  const findings = [];
  function addFinding(start, end) {
    findings.push({
      code: "UNAPPROVED_ICON_IMPORT",
      path,
      line: lineFor(content, start),
      value: content.slice(start, end),
    });
  }

  let scripts = [{ start: 0, end: content.length }];
  if (extension === ".svelte") {
    const { fragment, instance, module } = parse(content, { filename: path, modern: true });
    scripts = [instance?.content, module?.content].filter(Boolean);
    for (const specifier of templateImportSpecifiers(fragment)) {
      addFinding(specifier.start, specifier.end);
    }
  }

  for (const { start, end } of scripts) {
    const source = ts.createSourceFile(path, content.slice(start, end), ts.ScriptTarget.Latest, false, ts.ScriptKind.TS);
    function visit(node) {
      let specifier;
      if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) {
        specifier = node.moduleSpecifier;
      } else if (ts.isImportEqualsDeclaration(node) && ts.isExternalModuleReference(node.moduleReference)) {
        specifier = node.moduleReference.expression;
      } else if (ts.isImportTypeNode(node) && ts.isLiteralTypeNode(node.argument)) {
        specifier = node.argument.literal;
      } else if (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword) {
        specifier = node.arguments[0];
      }
      if (specifier && ts.isStringLiteralLike(specifier) && retiredIconModule.test(specifier.text)) {
        addFinding(start + specifier.getStart(source), start + specifier.end);
      }
      ts.forEachChild(node, visit);
    }
    visit(source);
  }
  return findings;
}

function inspectContent(path, content, allowColors = false) {
  const findings = [];
  if (!allowColors) {
    for (const match of content.matchAll(rawColorPattern)) {
      findings.push({
        code: "RAW_FEATURE_COLOR",
        path,
        line: lineFor(content, match.index ?? 0),
        value: match[0].trim(),
      });
    }
    for (const match of content.matchAll(rawNamedColorPattern)) {
      findings.push({
        code: "RAW_FEATURE_COLOR",
        path,
        line: lineFor(content, match.index ?? 0),
        value: match[0].trim(),
      });
    }
  }
  for (const match of content.matchAll(disallowedIconImportPattern)) {
    findings.push({
      code: "UNAPPROVED_ICON_IMPORT",
      path,
      line: lineFor(content, match.index ?? 0),
      value: match[0],
    });
  }
  return findings.concat(retiredIconImports(path, content));
}

function selfTest() {
  const color = inspectContent("fixture.svelte", "<style>p { color: #fff; }</style>");
  const icon = inspectContent("fixture.ts", 'import { Search } from "lucide-svelte";');
  const phosphor = inspectContent(
    "fixture.svelte",
    '<script>import { HorseIcon } from "phosphor-svelte";</script>',
  );
  const migrationComment = inspectContent(
    "fixture.svelte",
    '<!-- import Icon from "phosphor-svelte"; --><script>// import Icon from "phosphor-svelte";\n</script>',
  );
  const approved = inspectContent(
    "fixture.svelte",
    '<script>import Icon from "@skillplane/ui/icons/Icon.svelte";</script><p class="text-content">',
  );
  if (
    color[0]?.code !== "RAW_FEATURE_COLOR" ||
    icon[0]?.code !== "UNAPPROVED_ICON_IMPORT" ||
    phosphor[0]?.code !== "UNAPPROVED_ICON_IMPORT" ||
    migrationComment.length !== 0 ||
    approved.length !== 0
  ) {
    throw new Error("DESIGN_SYSTEM_LINTER_SELF_TEST_FAILED");
  }
}

if (process.argv.includes("--self-test")) selfTest();

const findings = [];
for (const root of roots) {
  for (const absolutePath of await walk(join(repoRoot, root))) {
    const path = relative(repoRoot, absolutePath).replaceAll("\\", "/");
    const content = await readFile(absolutePath, "utf8");
    findings.push(
      ...inspectContent(
        path,
        content,
        path === allowedColorFile || path.startsWith(brandFolder),
      ),
    );
  }
}

if (findings.length > 0) {
  process.stderr.write(
    `${JSON.stringify(
      {
        ok: false,
        code: "DESIGN_SYSTEM_POLICY_VIOLATION",
        findings,
      },
      null,
      2,
    )}\n`,
  );
  process.exit(1);
}

process.stdout.write(
  `${JSON.stringify({
    ok: true,
    code: "DESIGN_SYSTEM_POLICY_PASSED",
    roots,
    colorSource: allowedColorFile,
    brandSource: brandFolder,
    iconLibrary: "IconFn (@skillplane/ui/icons)",
  })}\n`,
);
