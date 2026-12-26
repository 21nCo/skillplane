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
// `[^label]:` is a footnote, whose content is plain text, and a blank label is only text.
const referenceDefinition =
  /^( {0,3}\[(?!\^)(?:\\.|[^[\]\\])+\]:)[ \t]*(?:<([^<>]*)>|([^\s<]\S*))/;
const blankLabel = /^ {0,3}\[[ \t]*\]/;
const titleSpacing = /(?:[ \t]*\r?\n[ \t]*|[ \t]+)(?=["'(])/y;
const linkTitle = /"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|\((?:\\.|[^()\\])*\)/y;
// A fence can open on the line of its list marker.
const itemMarkers = /^[ \t]*(?:(?:[-*+]|\d{1,9}[.)])[ \t]+)*/;
const openingFence = /^(?:`{3,}(?!.*`)|~{3,})/;
// HTML blocks that, like comments and fences, interrupt an open paragraph.
const htmlInterrupt =
  /^ {0,3}(?:<\?|<![A-Z]|<!\[CDATA\[|<(?:script|pre|style|textarea)(?=[ \t>]|$)|<\/?(?:address|article|aside|base|basefont|blockquote|body|caption|center|col|colgroup|dd|details|dialog|dir|div|dl|dt|fieldset|figcaption|figure|footer|form|frame|frameset|h[1-6]|head|header|hr|html|iframe|legend|li|link|main|menu|menuitem|nav|noframes|ol|optgroup|option|p|param|search|section|summary|table|tbody|td|tfoot|th|thead|title|tr|track|ul)(?=[ \t>]|\/>|$))/i;
const openingComment = /^ {0,3}<!--/;
const indentedCode = /^(?: {4}| {0,3}\t)[ \t]*\S/;
const listItem = /^ {0,3}(?:[-*+]|\d{1,9}[.)])[ \t]/;
const blockQuote = /^ {0,3}>/;
// An escaped character, backticks, the start of a comment or tag, or an angle-bracket link.
const inlineMarkup = /\\.|`+|<!--|<[a-zA-Z][a-zA-Z\d-]*(?=\s)|<(https?:\/\/[^\s<>]*)>/g;
// What can end a tag: a quoted value hides its content, any other quote or "<" is not a tag.
const tagPart = /=\s*(?:"[^"]*"|'[^']*')|["'<>]/g;

/** Whether `line` opens a list item or, inside a list, is indented like its content. */
const isInItem = (line, inList) =>
  listItem.test(line) || (inList && /^[ \t]/.test(line));

/** The fence that `line` opens. Outside a list, a far indent makes it code or text. */
function fenceOpenedBy(line, inList) {
  if (!inList && indentedCode.test(line)) return undefined;
  return openingFence.exec(line.replace(itemMarkers, ""))?.[0];
}

/**
 * Follows fenced code and comments that start a line. For each line, returns "opens" or
 * "continues" when it belongs to one, or null.
 */
function literalBlocks() {
  let closes = null;
  let inItem = false;
  return (line, inList) => {
    // Unindented text ends the list item, and a fence that is still open in it.
    if (inItem && /^\S/.test(line)) closes = null;
    const state = closes === null ? "opens" : "continues";
    let content = line;
    if (closes === null) {
      const fence = fenceOpenedBy(line, inList);
      if (fence) {
        inItem = isInItem(line, inList);
        closes = (end) => {
          const marker = end.trim();
          return (
            (inItem || !indentedCode.test(end)) &&
            marker.length >= fence.length &&
            marker === fence[0].repeat(marker.length)
          );
        };
        content = "";
      } else if (openingComment.test(line)) {
        closes = (end) => end.includes("-->");
        content = line.trimStart().slice("<!--".length);
        inItem = false;
      } else {
        return null;
      }
    }
    if (closes(content)) closes = null;
    return state;
  };
}

/** Whether no paragraph is open after `line`: it is blank, a heading, a rule or a "-". */
function endsParagraph(line) {
  if (/^[ \t]*$/.test(line)) return true;
  if (indentedCode.test(line)) return false;
  const text = line.replace(/[ \t]/g, "");
  return (
    text === "-" ||
    /^ {0,3}#{1,6}(?:[ \t]|$)/.test(line) ||
    /^([*_-])\1{2,}$/.test(text)
  );
}

/** A title separated from its destination by whitespace, with no blank line inside it. */
function titleAfter(text, destinationEnd) {
  titleSpacing.lastIndex = destinationEnd;
  if (!titleSpacing.test(text)) return null;
  const start = titleSpacing.lastIndex;
  linkTitle.lastIndex = start;
  const title = linkTitle.exec(text)?.[0];
  // A multiline title cannot consume an interrupting block in the next paragraph.
  if (
    title === undefined ||
    title
      .split(/\r?\n/)
      .slice(1)
      .some(
        (line) =>
          endsParagraph(line) ||
          blockQuote.test(line) ||
          listItem.test(line) ||
          openingComment.test(line) ||
          htmlInterrupt.test(line) ||
          fenceOpenedBy(line, false) ||
          /^ {0,3}(?:=+|--)[ \t]*$/.test(line),
      )
  )
    return null;
  return { text: title, end: start + title.length };
}

/** The destination, label and optional title of the reference definition on `line`. */
function parseDefinition(line, text, offset) {
  const match = blankLabel.test(line) ? null : referenceDefinition.exec(line);
  if (match === null) return null;
  const [prefix, label, angle, bare] = match;
  const title = titleAfter(text, offset + prefix.length);
  if (title && /^[ \t]*(?:\r?\n|$)/.test(text.slice(title.end))) {
    return { destination: angle ?? bare, label, title };
  }
  if (!/^[ \t]*$/.test(line.slice(prefix.length))) return null;
  return { destination: angle ?? bare, label, title: null };
}

/**
 * Moves exact definition destinations into `urls` and their labels and titles into
 * `literal` along with code blocks and comments that start a line. A definition cannot
 * interrupt a paragraph. Returns the blocks that are left.
 */
function takeReferenceDefinitions(text, urls, literal) {
  const literalBlock = literalBlocks();
  let canStart = true;
  let titleCanFollow = false;
  let inList = false;
  let inQuote = false;
  let titleEnd = 0;
  const lines = Array.from(text.matchAll(/([^\n]*?)(?:\r?\n|$)/g), (match) => {
    const [, line] = match;
    const quote = blockQuote.test(line);
    const startsQuote = quote && !inQuote;
    // A lazy continuation can omit ">" without ending the quoted paragraph.
    inQuote =
      quote || (inQuote && !canStart && !endsParagraph(line) && !listItem.test(line));
    if (match.index < titleEnd) return "";
    const block = literalBlock(line, inList);
    if (block !== null) {
      inQuote = false;
      if (block === "opens") inList = isInItem(line, inList);
      canStart = true;
      titleCanFollow = false;
      literal.push(line);
      return "";
    }
    if (canStart && /^\S/.test(line)) inList = false;
    // In a list, the same indent continues an item.
    if (canStart && !inList && !titleCanFollow && indentedCode.test(line)) {
      literal.push(line);
      return "";
    }
    const definition = canStart ? parseDefinition(line, text, match.index) : null;
    const ends = endsParagraph(line);
    const startsItem = !ends && listItem.test(line);
    if (ends && /^\S/.test(line)) inList = false;
    if (startsItem) inList = true;
    // A blank line keeps blocks apart, so a code span cannot reach into the next one.
    const kept = canStart || ends || startsItem || startsQuote ? `\n${line}` : line;
    canStart =
      definition !== null ||
      ends ||
      // Underlines the paragraph above it; without one, it is text that starts a paragraph.
      (!canStart && /^ {0,3}(?:=+|--)$/.test(line.trimEnd()));
    titleCanFollow = definition?.title === null;
    if (!definition) return kept;
    const { destination, label, title } = definition;
    literal.push(label);
    if (title) {
      titleEnd = title.end;
      literal.push(title.text);
    }
    if (/^https?:\/\//.test(destination)) urls.push(destination);
    else literal.push(destination);
    return "";
  });
  return lines.join("\n").split("\n\n");
}

/** Where the code span, comment or tag that `markup` opens at `start` ends, if it is closed. */
function inlineLiteralEnd(paragraph, markup, start) {
  const from = start + markup.length;
  if (markup === "<!--") {
    const end = paragraph.indexOf("-->", from);
    return end === -1 ? from : end + "-->".length;
  }
  if (/^<[a-zA-Z][a-zA-Z\d-]*$/.test(markup)) {
    const end = [...paragraph.slice(from).matchAll(tagPart)].find(
      ([part]) => !part.startsWith("="),
    );
    return end?.[0] === ">" ? from + end.index + 1 : from;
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

/** Only a closing bracket paired with an unescaped opener can introduce a title. */
function linkLabelEnds(markdown) {
  const ends = new Set();
  let depth = 0;
  for (const { 0: token, index } of markdown.matchAll(/\\.|\[|\]|\r?\n[ \t]*\r?\n/g)) {
    if (token.startsWith("\\")) continue;
    if (token === "[") depth += 1;
    else if (token === "]") {
      if (depth && markdown[index + 1] === "(") ends.add(index);
      if (depth) depth -= 1;
    } else depth = 0;
  }
  return ends;
}

/**
 * Every http(s) URL in a Markdown document. The destinations of inline links, `](url)` and
 * `](<url>)`, angle-bracket links and reference definitions are kept exactly (balanced
 * parentheses and trailing punctuation included); bare URLs are trimmed like GFM autolinks.
 */
export function markdownUrls(markdown) {
  const labelEnds = linkLabelEnds(markdown);
  const urls = [];
  const literal = [];
  let rest = "";
  let index = 0;
  for (const match of markdown.matchAll(/\]\(\s*/g)) {
    if (match.index < index) continue;
    let start = match.index + match[0].length;
    let end;
    const angled = markdown[start] === "<";
    if (angled) {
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
    const destinationEnd = angled ? end + 1 : end;
    const title = labelEnds.has(match.index)
      ? titleAfter(markdown, destinationEnd)
      : null;
    const hasTitle = title && /^[ \t\r\n]*\)/.test(markdown.slice(title.end));
    const exact = /^https?:\/\//.test(destination);
    if (!exact && !hasTitle) continue;
    if (exact) urls.push(destination);
    rest += markdown.slice(index, exact ? match.index : destinationEnd) + " ";
    index = hasTitle ? title.end : end;
    if (hasTitle) literal.push(title.text);
  }
  rest += markdown.slice(index);
  // Code, comments, link titles and definition labels only go through the bare URL pass.
  // Exact destinations leave the text, so that pass does not return them again.
  const blocks = takeReferenceDefinitions(rest, urls, literal).map((block) =>
    takeAngleBracketLinks(block, urls),
  );
  rest = [...blocks, ...literal].join("\n");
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
