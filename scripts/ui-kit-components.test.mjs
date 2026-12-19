import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import {
  checkNewViolations,
  config,
  inScope,
  reportAll,
  scanSource,
} from "./ui-kit-components.mjs";

const app = `${config.roots[0]}x/`;
const kit = config.kitDirs[0];

const violatingFixture = [
  '<script lang="ts">',
  '  const host = document.createElement("button");',
  "  document.body.appendChild(host);",
  "</script>",
  "",
  '<button class="text-[13px] z-[1000]" onclick={() => {}}>Save</button>',
  '<span title="Saved">Saved</span>',
  "<input",
  '  type="text"',
  "  title={label}",
  "/>",
  "<select></select>",
  "<textarea></textarea>",
  '<div class="fixed inset-0 bg-black/40"></div>',
  '<Dialog title="Kit dialogs may take a title" />',
  '<iframe title="Preview" src="/x"></iframe>',
  "<!-- <button>commented out</button> -->",
  "",
].join("\n");

/** Creates a throwaway Git repository with one committed file. */
function repoWith(files) {
  const cwd = mkdtempSync(path.join(tmpdir(), "ui-kit-check-"));
  const git = (...args) => execFileSync("git", args, { cwd, encoding: "utf8" });
  git("init", "-q", "-b", "dev");
  git("config", "user.email", "test@example.com");
  git("config", "user.name", "Test");
  for (const [file, text] of Object.entries(files)) write(cwd, file, text);
  git("add", "-A");
  git("commit", "-qm", "base", "--allow-empty");
  return { cwd, git, base: git("rev-parse", "HEAD").trim() };
}

/** Writes a file, creating its folders. */
function write(cwd, file, text) {
  mkdirSync(path.dirname(path.join(cwd, file)), { recursive: true });
  writeFileSync(path.join(cwd, file), text);
}

test("flags every rule in a deliberately violating fixture", () => {
  const { violations } = scanSource(`${app}Bad.svelte`, violatingFixture);
  assert.deepEqual(
    violations.map(({ line, rule }) => `${line} ${rule}`),
    [
      "2 raw-control",
      "3 hand-rolled-overlay",
      "6 arbitrary-text-size",
      "6 arbitrary-z-index",
      "6 raw-control",
      "7 title-tooltip",
      "8 raw-control",
      "10 title-tooltip",
      "12 raw-control",
      "13 raw-control",
      "14 hand-rolled-overlay",
    ],
  );
});

test("ignores colours, kit components and element names in scripts", () => {
  const source = [
    "<script>",
    '  const kind = "<button>";',
    "</script>",
    '<Button class="text-[var(--accent)] text-[#fff] z-10" title="Save" />',
    "<svelte:head><title>Page</title></svelte:head>",
    "",
  ].join("\n");
  assert.deepEqual(scanSource(`${app}Ok.svelte`, source).violations, []);
});

test("flags raw controls and title tooltips in TSX markup", () => {
  const source = [
    "export const Bad = () => (",
    '  <button title="Save" onClick={() => save(<Thing />)}>Save</button>',
    ");",
    "",
  ].join("\n");
  assert.deepEqual(
    scanSource(`${app}Bad.tsx`, source).violations.map(
      ({ line, rule }) => `${line} ${rule}`,
    ),
    ["2 raw-control", "2 title-tooltip"],
  );
});

test("an inline escape with a reason exempts its line and the next", () => {
  const source = [
    "<!-- ui-kit-exempt: native file picker -->",
    '<input type="file" />',
    "<button>x</button> <!-- ui-kit-exempt: -->",
    "",
  ].join("\n");
  const result = scanSource(`${app}File.svelte`, source);
  assert.equal(result.escapes, 1);
  assert.deepEqual(
    result.violations.map(({ line }) => line),
    [3],
  );
});

test("scopes the check to app code outside the kit and tests", () => {
  assert.equal(inScope(`${app}A.svelte`), true);
  assert.equal(inScope(`${app}a.ts`), true);
  assert.equal(inScope(`${kit}Button.svelte`), false);
  assert.equal(inScope(`${app}a.test.ts`), false);
  assert.equal(inScope(`${app}tests/A.svelte`), false);
  assert.equal(inScope("not-an-app-root/a.ts"), false);
  assert.equal(inScope(`${app}a.css`), false);
  for (const dir of config.excludeDirs) {
    assert.equal(inScope(`${dir}A.svelte`), false);
  }
});

test("blocks only violations a change adds", () => {
  const existing = '<button>old</button>\n<span title="old">x</span>\n';
  const { cwd, git, base } = repoWith({
    [`${app}Old.svelte`]: existing,
    [`${app}Moved.svelte`]: "<button>a</button>\n",
  });
  try {
    assert.deepEqual(checkNewViolations(cwd, base), []);
    write(
      cwd,
      `${app}Old.svelte`,
      `<p>intro</p>\n${existing.replace("old</button>", "older</button>")}`,
    );
    git("mv", `${app}Moved.svelte`, `${app}Renamed.svelte`);
    assert.deepEqual(checkNewViolations(cwd, base), []);
    write(cwd, `${app}Old.svelte`, `${existing}<button>new</button>\n`);
    write(cwd, `${app}New.svelte`, violatingFixture);
    write(cwd, `${kit}Button.svelte`, "<button>kit</button>\n");
    const added = checkNewViolations(cwd, base);
    assert.deepEqual(
      added
        .filter(({ file }) => file.endsWith("Old.svelte"))
        .map(({ line, rule }) => `${line} ${rule}`),
      ["3 raw-control"],
    );
    assert.equal(added.filter(({ file }) => file.endsWith("New.svelte")).length, 11);
    assert.equal(
      added.some(({ file }) => file.startsWith(kit)),
      false,
    );
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});

test("reports existing violations and escapes across tracked files", () => {
  const { cwd } = repoWith({
    [`${app}A.svelte`]:
      "<button>a</button>\n<!-- ui-kit-exempt: test -->\n<select></select>\n",
    [`${kit}B.svelte`]: "<button>kit</button>\n",
  });
  try {
    const report = reportAll(cwd);
    assert.equal(report.total, 1);
    assert.equal(report.escapes, 1);
    assert.equal(report.byRule["raw-control"], 1);
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});
