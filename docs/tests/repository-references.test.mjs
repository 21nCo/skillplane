import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  checkRepositoryReferences,
  movingReferencePath,
  publishedReadmes,
} from "../scripts/repository-references.mjs";

const repository = "21nCo/skillplane";
const pinned = "0".repeat(40);
const readme = `# Test package

- [Local-first workspaces](https://github.com/21nCo/skillplane/blob/main/docs/local-first-workspaces.md)
- [Docs folder](https://github.com/21nCo/skillplane/tree/main/docs).
- [Licence](https://github.com/21nCo/skillplane/blob/HEAD/packages/test/LICENSE#terms)
- [Pinned](https://github.com/21nCo/skillplane/blob/${pinned}/docs/removed-on-dev.md)
- [Tagged](https://github.com/21nCo/skillplane/blob/v1.2.0/docs/removed-on-dev.md)
- [Raw](https://raw.githubusercontent.com/21nCo/skillplane/dev/docs/raw%20file.md)
- [Full ref](https://raw.githubusercontent.com/21nCo/skillplane/refs/heads/main/docs/full-ref.md)
- [Parentheses](https://github.com/21nCo/skillplane/blob/dev/docs/guide(v2).md)
- [Underscore](https://github.com/21nCo/skillplane/blob/main/docs/guide_)
- See https://github.com/21nCo/skillplane/blob/main/docs/local-first-workspaces.md.
- [Issues](https://github.com/21nCo/skillplane/issues)
- [Other repository](https://github.com/21nCo/other/blob/main/docs/missing.md)
`;

function checkout(files) {
  const root = mkdtempSync(join(tmpdir(), "skillplane-readme-refs-"));
  for (const path of ["packages/test/README.md", ...files]) {
    mkdirSync(join(root, path, ".."), { recursive: true });
    writeFileSync(join(root, path), path.endsWith("README.md") ? readme : "test");
  }
  writeFileSync(
    join(root, "release-packages.json"),
    JSON.stringify([{ path: "packages/test" }]),
  );
  return root;
}

test("a same-repository README link fails when the dev candidate drops the file", () => {
  const shared = ["packages/test/LICENSE", "docs/raw file.md"];
  const present = checkout([
    "docs/local-first-workspaces.md",
    "docs/full-ref.md",
    "docs/guide(v2).md",
    "docs/guide_",
    ...shared,
  ]);
  const removed = checkout(["docs/guide", ...shared]);
  try {
    assert.deepEqual(publishedReadmes(present), ["packages/test/README.md"]);
    assert.deepEqual(
      checkRepositoryReferences({
        root: present,
        readmes: publishedReadmes(present),
        repository,
      }),
      [],
    );
    // The published main copy may still be live; the checkout decides.
    assert.deepEqual(
      checkRepositoryReferences({
        root: removed,
        readmes: publishedReadmes(removed),
        repository,
      }).map((failure) => failure.href),
      [
        "https://github.com/21nCo/skillplane/blob/main/docs/local-first-workspaces.md",
        "https://raw.githubusercontent.com/21nCo/skillplane/refs/heads/main/docs/full-ref.md",
        // Not truncated to docs/guide, which this checkout does have.
        "https://github.com/21nCo/skillplane/blob/dev/docs/guide(v2).md",
        // Not trimmed to docs/guide either.
        "https://github.com/21nCo/skillplane/blob/main/docs/guide_",
      ],
    );
  } finally {
    rmSync(present, { recursive: true, force: true });
    rmSync(removed, { recursive: true, force: true });
  }
});

test("pinned commits, tags, other repositories and non-file pages keep their targets", () => {
  for (const href of [
    `https://github.com/21nCo/skillplane/blob/${pinned}/docs/removed-on-dev.md`,
    "https://github.com/21nCo/skillplane/blob/v1.2.0/docs/removed-on-dev.md",
    "https://github.com/21nCo/other/blob/main/docs/missing.md",
    "https://github.com/21nCo/skillplane/issues",
    "https://skillplane.dev/docs/setup",
  ]) {
    assert.equal(movingReferencePath(href, repository), null, href);
  }
  assert.equal(
    movingReferencePath(
      "https://raw.githubusercontent.com/21nCo/skillplane/dev/docs/raw%20file.md",
      repository,
    ),
    "docs/raw file.md",
  );
});

const guide = "https://github.com/21nCo/skillplane/blob/main/docs/guide";

/** The links that fail in a checkout of `files` whose README is `markdown`. */
function failingLinks(files, markdown) {
  const root = checkout(files);
  try {
    writeFileSync(join(root, "packages/test/README.md"), markdown);
    return checkRepositoryReferences({
      root,
      readmes: publishedReadmes(root),
      repository,
    }).map((failure) => failure.href);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

for (const [form, markdown] of [
  ["angle-bracket link", `See <${guide}_> for more.\n`],
  ["reference definition", `See [guide].\n\n[guide]: ${guide}_\n`],
  [
    "reference definition in angle brackets",
    `See [guide].\n\n   [guide]: <${guide}_>\n`,
  ],
  [
    "reference definition with a title",
    `See [guide].\n\n[guide]: ${guide}_ "The guide"\n`,
  ],
  [
    "reference definition with escaped quotes in its title",
    `See [guide].\n\n[guide]: ${guide}_ "The \\"quick start\\" guide"\n`,
  ],
  [
    "reference definition after another one",
    `See [guide].\n\n[local]: ./local.md\n[guide]: ${guide}_\n`,
  ],
  ["reference definition after a heading", `## Links\n[guide]: ${guide}_\n`],
  ["reference definition after a comment", `<!-- Links -->\n[guide]: ${guide}_\n`],
  [
    "reference definition after a comment of several lines",
    `<!-- Links used\nabove -->\n[guide]: ${guide}_\n`,
  ],
  [
    "reference definition after a title on its own line",
    `[local]: ./local.md\n"Local"\n[guide]: ${guide}_\n`,
  ],
  [
    "reference definition after an underlined heading",
    `Links\n===\n[guide]: ${guide}_\n`,
  ],
  ["angle-bracket link after a comment", `<!-- Links -->\n\nSee <${guide}_>.\n`],
  ["angle-bracket link after an escaped backslash", `See \\\\<${guide}_>.\n`],
  [
    "reference definition after fenced code",
    `\`\`\`sh\nrun <!-- this\n\`\`\`\n[guide]: ${guide}_\n`,
  ],
  [
    "reference definition with code in its label",
    `See [\`guide\`].\n\n[\`guide\`]: ${guide}_\n`,
  ],
  ["angle-bracket link after a code span", `Run \`setup\`, see <${guide}_>.\n`],
  ["angle-bracket link after a lone backtick", `A \` mark, see <${guide}_>.\n`],
  ["angle-bracket link in a list item", `- Setup\n\n    See <${guide}_>.\n`],
  [
    "angle-bracket link after a fence shown in indented code",
    `    \`\`\`md\n\nSee <${guide}_>.\n`,
  ],
  [
    "angle-bracket link between backticks of different blocks",
    `## A \` marker\nSee <${guide}_> and a \` marker.\n`,
  ],
  [
    "angle-bracket link after fenced code on a list marker line",
    `1. \`\`\`sh\n   npm install\n   \`\`\`\n\nSee <${guide}_>.\n`,
  ],
  [
    "angle-bracket link in a list item after fenced code on its marker line",
    `- \`\`\`sh\n  npm install\n  \`\`\`\n\n    See <${guide}_>.\n`,
  ],
  ["angle-bracket link inside a tag pair", `<b title="a > b"><${guide}_></b>\n`],
  ["angle-bracket link after a lone angle bracket", `If a <b then <${guide}_>.\n`],
]) {
  test(`the exact destination is checked: ${form}`, () => {
    assert.deepEqual(failingLinks(["docs/guide"], markdown), [`${guide}_`]);
    assert.deepEqual(failingLinks(["docs/guide_"], markdown), []);
  });
}

test("a URL in text is still trimmed, also where it only resembles a definition", () => {
  for (const markdown of [
    `See ${guide}.\n`,
    `[^1]: ${guide}.\n`,
    `[Note]: ${guide}. Read it first.\n`,
    `    [guide]: ${guide}.\n`,
    `For setup, see\n[Guide]: ${guide}.\n`,
    `See \\<${guide}.>\n`,
    `===\n[Guide]: ${guide}.\n`,
    `[local]: ./local.md "Local"\n"Text"\n[Guide]: ${guide}.\n`,
    `<!-- See <${guide}.> -->\n`,
    `See <!-- <${guide}.> --> this.\n`,
    `<!--\n\n[guide]: ${guide}.\n\n-->\n`,
    `<!-- See <${guide}.>\n`,
    `See <span data-guide="<${guide}.>">the guide</span>.\n`,
    `[ ]: ${guide}.\n`,
    `#\u00a0Links\n[Guide]: ${guide}.\n`,
  ]) {
    assert.deepEqual(failingLinks(["docs/guide"], markdown), [], markdown);
    assert.deepEqual(failingLinks([], markdown), [guide], markdown);
  }
});

test("a URL in code is still trimmed", () => {
  for (const markdown of [
    `\`\`\`\n[guide]: ${guide}_\n\`\`\`\n`,
    `\`\`\`md\nSee:\n\n[guide]: ${guide}_\n\n<${guide}_>\n\`\`\`\n`,
    `~~~~\n~~~\n[guide]: ${guide}_\n~~~~\n`,
    `\`\`\`\n\n[guide]: ${guide}_\n`,
    `- Setup\n\n    \`\`\`\n\n    <${guide}_>\n    \`\`\`\n`,
    `See \`<${guide}_>\`.\n`,
    `See \`\` \` <${guide}_>\n\`\`.\n`,
    `Example:\n\n    See <${guide}_>.\n`,
    `1. \`\`\`sh\n   open <${guide}_>\n   \`\`\`\n`,
  ]) {
    assert.deepEqual(failingLinks(["docs/guide"], markdown), [], markdown);
    assert.deepEqual(failingLinks([], markdown), [guide], markdown);
  }
});

const other = new URL("other", guide).href;

for (const [form, markdown, expected] of [
  [
    "an escaped opening bracket before a title-shaped phrase",
    `\\[guide](/local "see <${guide}_>")`,
    [`${guide}_`],
  ],
  [
    "an unmatched closing bracket after a completed link label",
    `[x](/page) guide](/local "see <${guide}_>")`,
    [`${guide}_`],
  ],
  [
    "a nested label and an escaped closing bracket",
    `[a [guide] \\]](/local "see <${guide}_>")`,
    [guide],
  ],
  [
    "a comment after a definition-shaped line",
    `[guide]: ${guide}. <!-- note -->`,
    [guide],
  ],
  [
    "an angle-bracket URL in an inline title",
    `[guide](${guide} "see <${other}.>")`,
    [guide, other],
  ],
  ["a URL in a definition title", `[guide]: ${guide} "see ${other}"`, [guide, other]],
  ["a multiline definition title", `[guide]: ${guide}_ "first\nsecond"`, [`${guide}_`]],
  [
    "an HTML block that interrupts an apparent definition title",
    `[guide]: /local "title\n<pre></pre>\n<${guide}_>\nend"`,
    [`${guide}_`],
  ],
  [
    "a heading that interrupts an apparent definition title",
    `[guide]: /local "title\n# <${guide}_>\nend"`,
    [`${guide}_`],
  ],
  [
    "a code span across a lazy blockquote continuation",
    `> Run \`a\nlazy\n> <${guide}.> b\` now`,
    [guide],
  ],
  [
    "backticks across a paragraph and a blockquote",
    `A lone \` and <${guide}_>\n> another \` there`,
    [`${guide}_`],
  ],
  [
    "a rule-shaped line with a nonbreaking space",
    `***\u00a0\n[guide]: ${guide}.`,
    [guide],
  ],
  ["a URL in a definition label", `[${other}]: ${guide}`, [guide, other]],
]) {
  test(`checks only the intended URL paths with ${form}`, () => {
    assert.deepEqual(failingLinks([], markdown), expected);
  });
}

for (const [kind, separator] of [
  ["heading", "# Heading"],
  ["rule", "***"],
]) {
  test(`trims the URL in indented code after a ${kind} ends a list`, () => {
    const markdown = `- item\n${separator}\n\n    <${guide}.>`;
    assert.deepEqual(failingLinks([], markdown), [guide]);
  });
}

for (const fence of ["~~~", "```"]) {
  test(`an over-indented ${fence} marker stays inside the fence`, () => {
    const opening = `${fence}\n    ${fence}`;
    assert.deepEqual(failingLinks([], `${opening}\n${fence}\n<${guide}_>`), [
      `${guide}_`,
    ]);
    assert.deepEqual(failingLinks([], `${opening}\n[guide]: ${guide}_\n${fence}`), [
      guide,
    ]);
  });
}
