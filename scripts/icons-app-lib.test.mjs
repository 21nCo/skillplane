import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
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
  "layout/WorkspaceSwitcher",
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

test("the migrated app library components do not mention phosphor-svelte", () => {
  const offenders = migratedComponents
    .map((component) => `app/src/lib/${component}.svelte`)
    // A listed file that does not exist fails the read, and so the test.
    .filter((path) =>
      readFileSync(new URL(`../${path}`, import.meta.url), "utf8").includes(
        "phosphor-svelte",
      ),
    );
  assert.deepEqual(offenders, []);
});
