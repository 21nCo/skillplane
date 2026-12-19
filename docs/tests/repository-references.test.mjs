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
