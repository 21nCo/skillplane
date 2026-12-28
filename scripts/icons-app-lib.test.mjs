import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { compile, parse } from "svelte/compiler";
import ts from "typescript";
// Includes the existing assertion that the IconFn output is current.
import "./icons-complete.test.mjs";

const migratedComponents = [
  "analytics/AnalyticsDashboard",
  "audit/AuditExplorer",
  "auth/AuthAlert",
  "contexts/ContextEditor",
  "contexts/ContextProfileEditor",
  "contexts/KnowledgeEditor",
  "contexts/NoteEditor",
  "contexts/RevisionHistory",
  "layout/AppShell",
  "layout/Sidebar",
  "layout/Topbar",
  "layout/WorkspaceRequired",
  "markdown/MarkdownEditor",
  "skills/BundleUploader",
  "skills/LearningMetadata",
  "skills/PolicyEditor",
  "skills/ReviewDecision",
  "skills/SkillEditor",
  "skills/SkillState",
  "skills/VersionDiff",
  "skills/VersionHistory",
  "skills/VersionTimeline",
];

test("the migrated app library components have no Phosphor imports", () => {
  const imports = migratedComponents.flatMap((component) => {
    const filename = `app/src/lib/${component}.svelte`;
    const source = readFileSync(new URL(`../${filename}`, import.meta.url), "utf8");
    const { instance, module } = parse(source, { filename, modern: true });
    // Read original scripts for type imports, and compiled output for template expressions.
    const scripts = [instance, module]
      .filter(Boolean)
      .map(({ content }) => source.slice(content.start, content.end));
    scripts.push(compile(source, { filename }).js.code);
    return scripts
      .flatMap((script) => ts.preProcessFile(script, true, true).importedFiles)
      .filter(({ fileName }) => /^phosphor-svelte(?:\/|$)/u.test(fileName))
      .map(({ fileName }) => `${filename}: ${fileName}`);
  });
  assert.deepEqual([...new Set(imports)], []);
});
