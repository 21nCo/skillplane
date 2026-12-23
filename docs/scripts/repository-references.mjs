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

// The start of a link reference definition, `[label]: url` or `[label]: <url>`.
// `[^label]:` is a footnote, whose content is plain text.
const referenceDefinition =
  /^ {0,3}\[(?!\^)(?:\\.|[^[\]\\])+\]:[ \t]*(?:<([^<>]*)>|([^\s<]\S*))/;
const titles = [/^"(?:\\.|[^"\\])*"$/, /^'(?:\\.|[^'\\])*'$/, /^\((?:\\.|[^()\\])*\)$/];
const isTitle = (text) => titles.some((title) => title.test(text));
const openingFence = /^[ \t]*(`{3,}(?!.*`)|~{3,})/;
const openingComment = /^ {0,3}<!--/;
const indentedCode = /^(?: {4}| {0,3}\t)[ \t]*\S/;
const listItem = /^ {0,3}(?:[-*+]|\d{1,9}[.)])[ \t]/;
// An escaped character, backticks, the start of a comment, or an angle-bracket link.
const inlineMarkup = /\\.|`+|<!--|<(https?:\/\/[^\s<>]*)>/g;

/** Moves fenced code and comments that start a line from `text` into `literal`. */
function takeLiteralBlocks(text, literal) {
  let closes = null;
  return text.split(/\r?\n/).map((line) => {
    let content = line;
    if (closes === null) {
      const fence = openingFence.exec(line)?.[1];
      if (fence) {
        closes = (end) =>
          end.trim().length >= fence.length &&
          end.trim() === fence[0].repeat(end.trim().length);
        content = "";
      } else if (openingComment.test(line)) {
        closes = (end) => end.includes("-->");
        content = line.trimStart().slice("<!--".length);
      } else {
        return line;
      }
    }
    literal.push(line);
    if (closes(content)) closes = null;
    return "";
  });
}

/** Whether no paragraph is open after `line`: it is blank, a heading, a rule or a "-". */
function endsParagraph(line) {
  const text = line.trim();
  if (text === "") return true;
  if (indentedCode.test(line)) return false;
  return (
    text === "-" ||
    /^#{1,6}(?!\S)/.test(text) ||
    /^([*_-])\1{2,}$/.test(text.replace(/[ \t]/g, ""))
  );
}

/**
 * Moves the exact http(s) destinations of reference definitions from `lines` into `urls`,
 * and indented code into `literal`. A definition cannot interrupt a paragraph, so its text
 * is only text there.
 */
function takeReferenceDefinitions(lines, urls, literal) {
  let canStart = true;
  let titleCanFollow = false;
  let inList = false;
  return lines.map((line) => {
    if (canStart && /^\S/.test(line)) inList = false;
    // In a list, the same indent continues an item.
    if (canStart && !inList && !titleCanFollow && indentedCode.test(line)) {
      literal.push(line);
      return "";
    }
    const match = canStart ? referenceDefinition.exec(line) : null;
    const tail = match === null ? "" : line.slice(match[0].length);
    const isDefinition =
      match !== null &&
      (tail.trim() === "" || (/^[ \t]/.test(tail) && isTitle(tail.trim())));
    const ends = endsParagraph(line);
    if (!ends && listItem.test(line)) inList = true;
    canStart =
      isDefinition ||
      ends ||
      (titleCanFollow && isTitle(line.trim())) ||
      // Underlines the paragraph above it; without one, it is text that starts a paragraph.
      (!canStart && /^ {0,3}(?:=+|--)$/.test(line.trimEnd()));
    titleCanFollow = isDefinition && tail.trim() === "";
    const destination = isDefinition ? (match[1] ?? match[2]) : "";
    if (!/^https?:\/\//.test(destination)) return line;
    urls.push(destination);
    return "";
  });
}

/** Where the code span or comment that `markup` opens at `start` ends, if it is closed. */
function inlineLiteralEnd(paragraph, markup, start) {
  const from = start + markup.length;
  if (markup === "<!--") {
    const end = paragraph.indexOf("-->", from);
    return end === -1 ? from : end + "-->".length;
  }
  if (!markup.startsWith("`")) return from;
  // Only a run of as many backticks closes a code span.
  for (const run of paragraph.slice(from).matchAll(/`+/g))
    if (run[0] === markup) return from + run.index + markup.length;
  return from;
}

/** Moves the exact destinations of angle-bracket links from `paragraph` into `urls`. */
function takeAngleBracketLinks(paragraph, urls) {
  let rest = "";
  let index = 0;
  let literalEnd = 0;
  for (const match of paragraph.matchAll(inlineMarkup)) {
    if (match.index < literalEnd) continue;
    const [markup, url] = match;
    literalEnd = inlineLiteralEnd(paragraph, markup, match.index);
    if (url === undefined) continue;
    urls.push(url);
    rest += paragraph.slice(index, match.index) + " ";
    index = literalEnd;
  }
  return rest + paragraph.slice(index);
}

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
  // Code and comments hold no links, so their text only goes through the bare URL pass.
  // Exact destinations leave the text, so that pass does not return them again.
  const literal = [];
  const lines = takeReferenceDefinitions(
    takeLiteralBlocks(rest, literal),
    urls,
    literal,
  );
  const paragraphs = lines
    .map((line) => line.trimEnd())
    .join("\n")
    .split("\n\n")
    .map((paragraph) => takeAngleBracketLinks(paragraph, urls));
  rest = [...paragraphs, ...literal].join("\n");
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
