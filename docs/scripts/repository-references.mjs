// Checkout-aware check for links from published READMEs back into this repository.
// A link to a moving branch (main, dev, HEAD) must point at a file this checkout still
// has, so a file removed on `dev` fails here even while the published `main` copy is live.
// Links pinned to a commit or tag keep their target and are left to the live HTTP check.
import { existsSync, readFileSync } from "node:fs";
import { join, normalize } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const movingRefs = new Set(["main", "dev", "HEAD"]);

/** Every http(s) URL in a Markdown document (inline links, references and autolinks). */
export function markdownUrls(markdown) {
  return [...markdown.matchAll(/https?:\/\/[^\s<>()"'`\]]+/g)].map((match) =>
    match[0].replace(/[.,;:!?*_]+$/, ""),
  );
}

/** The repository path a GitHub URL points at on a moving branch, or null. */
export function movingReferencePath(href, repository) {
  let url;
  try {
    url = new URL(href);
  } catch {
    return null;
  }
  const parts = url.pathname.split("/").filter(Boolean);
  let ref;
  let path;
  if (url.hostname === "github.com") {
    const [owner, repo, kind, ...rest] = parts;
    if (`${owner}/${repo}`.toLowerCase() !== repository.toLowerCase()) return null;
    if (!["blob", "tree", "raw"].includes(kind)) return null;
    [ref, ...path] = rest;
  } else if (url.hostname === "raw.githubusercontent.com") {
    const [owner, repo, ...rest] = parts;
    if (`${owner}/${repo}`.toLowerCase() !== repository.toLowerCase()) return null;
    [ref, ...path] = rest;
  } else {
    return null;
  }
  if (!movingRefs.has(ref)) return null;
  try {
    return path.map((segment) => decodeURIComponent(segment)).join("/");
  } catch {
    return path.join("/");
  }
}

/** Failures for README links to moving branches whose path is missing from `root`. */
export function checkRepositoryReferences({ root, readmes, repository }) {
  const failures = [];
  for (const readme of readmes) {
    for (const href of new Set(
      markdownUrls(readFileSync(join(root, readme), "utf8")),
    )) {
      const path = movingReferencePath(href, repository);
      if (path === null) continue;
      const target = normalize(path);
      if (target.startsWith("..") || !existsSync(join(root, target))) {
        failures.push({ readme, href, reason: `${path} is not in this checkout` });
      }
    }
  }
  return failures;
}

/** The README of every published npm package (release-packages.json), relative to `root`. */
export function publishedReadmes(root) {
  const packages = JSON.parse(
    readFileSync(join(root, "release-packages.json"), "utf8"),
  );
  return packages.map((entry) => join(entry.path, "README.md"));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const root = fileURLToPath(new URL("../..", import.meta.url));
  const readmes = publishedReadmes(root);
  const failures = checkRepositoryReferences({
    root,
    readmes,
    repository: "21nCo/skillplane",
  });
  for (const failure of failures)
    console.error(`${failure.readme}: ${failure.href} (${failure.reason})`);
  console.log(`Checked repository links in ${readmes.join(", ")}.`);
  if (failures.length > 0) process.exitCode = 1;
}
