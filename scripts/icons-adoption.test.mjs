import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import ts from "typescript";
// This suite also runs the generated-output and module checks in icons-complete.
import { phosphorImports } from "./icons-packages.test.mjs";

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

test("no repository source imports phosphor-svelte", () => {
  const imports = [];
  for (const path of repositoryFiles()) {
    if (!/\.(?:svelte|[cm]?[jt]sx?)$/u.test(path)) continue;
    const source = readFileSync(join(root, path), "utf8");
    if (path.endsWith(".svelte")) {
      imports.push(...phosphorImports(path, source));
    } else {
      for (const { fileName } of ts.preProcessFile(source, true, true).importedFiles) {
        if (phosphorModule.test(fileName)) imports.push(`${path}: ${fileName}`);
      }
    }
  }
  assert.deepEqual(imports.sort(), []);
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
