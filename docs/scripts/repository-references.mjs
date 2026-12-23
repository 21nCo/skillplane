// Checkout-aware check for links from published READMEs back into this repository.
// A link to a moving branch (main, dev, HEAD) must point at a file this checkout still
// has, so a file removed on `dev` fails here even while the published `main` copy is live.
// Links pinned to a commit or tag keep their target and are left to the live HTTP check.
import { existsSync, readFileSync } from "node:fs";
import { join, normalize } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const movingRefs = new Set(["main", "dev", "HEAD"]);

/** Trims a bare URL the way GFM autolinks do: trailing punctuation and unbalanced ")". */
function trimBareUrl(match) {
  let url = match;
  for (;;) {
    const trimmed = url.replace(/[.,;:!?*_]+$/, "");
    const unbalanced =
      trimmed.endsWith(")") && trimmed.split(")").length > trimmed.split("(").length;
    url = unbalanced ? trimmed.slice(0, -1) : trimmed;
    if (!unbalanced) return url;
  }
}

// A link reference definition on one line, `[label]: url` or `[label]: <url>`, with nothing
// but an optional title after it. `[^label]:` is a footnote, whose content is plain text.
const referenceDefinition =
  /^ {0,3}\[(?!\^)(?:\\.|[^[\]\\\r\n])+\]:[ \t]*(?:<(https?:\/\/[^<>\r\n]*)>|(https?:\/\/\S+))(?=[ \t]*$|[ \t]+(?:"[^"]*"|'[^']*'|\([^()]*\))[ \t]*$)/gm;
const angleBracketLink = /<(https?:\/\/[^\s<>]*)>/g;

/**
 * Every http(s) URL in a Markdown document. The destinations of inline links, `](url)` and
 * `](<url>)`, angle-bracket links and reference definitions are kept exactly (balanced
 * parentheses and trailing punctuation included); bare URLs are trimmed like GFM autolinks.
 */
export function markdownUrls(markdown) {
  const urls = [];
  let rest = "";
  let index = 0;
  for (const match of markdown.matchAll(/\]\(\s*/g)) {
    if (match.index < index) continue;
    let start = match.index + match[0].length;
    let end;
    if (markdown[start] === "<") {
      start += 1;
      end = markdown.indexOf(">", start);
      if (end === -1) continue;
    } else {
      let depth = 0;
      for (end = start; end < markdown.length && !/\s/.test(markdown[end]); end += 1) {
        if (markdown[end] === "(") depth += 1;
        else if (markdown[end] === ")" && depth-- === 0) break;
      }
    }
    const destination = markdown.slice(start, end);
    if (!/^https?:\/\//.test(destination)) continue;
    urls.push(destination);
    rest += markdown.slice(index, match.index) + " ";
    index = end;
  }
  rest += markdown.slice(index);
  // Taken out of the text, so the bare URL pass below does not return them again.
  const keepExactly = (_match, ...groups) => {
    urls.push(groups[0] ?? groups[1]);
    return " ";
  };
  rest = rest
    .replace(referenceDefinition, keepExactly)
    .replace(angleBracketLink, keepExactly);
  for (const match of rest.matchAll(/https?:\/\/[^\s<>"'`\]]+/g))
    urls.push(trimBareUrl(match[0]));
  return urls;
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
  // GitHub also accepts the full ref name: .../refs/heads/main/<path>.
  if (ref === "refs" && path[0] === "heads" && path.length > 1) [, ref, ...path] = path;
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
