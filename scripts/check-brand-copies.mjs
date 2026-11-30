#!/usr/bin/env node
// Flags brand copies committed in this repository. The Skillplane brand files come from the pinned version on the
// 21n CDN (scripts/brand.mjs), so a tracked file must not be:
// - byte-identical to a published brand file, or named like a favicon, app icon, OG card or the old PNG logo;
// - a source file containing the outline of the mark or the wordmark;
// - a source file hard-coding one of the brand's colours (from the version's tokens.json), as hex or rgb().
// Git-ignored copies (what scripts/brand.mjs writes) are fine.
//
//   node scripts/check-brand-copies.mjs [--warn] [<path>...]      # default paths: app packages mcp docs
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, lstatSync, readFileSync } from "node:fs";
import { extname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { brandListing, BRAND_VERSION, fetchVerified } from "./brand.mjs";

const repoRoot = fileURLToPath(new URL("..", import.meta.url));
const args = process.argv.slice(2);
const warnOnly = args.includes("--warn");
const given = args.filter((arg) => !arg.startsWith("--"));
const paths = given.length > 0 ? given : ["app", "packages", "mcp", "docs"];

// What a copy looks like: published file hashes, outline path data, and brand colours.
const listing = await brandListing();
const hashes = new Map();
const outlines = new Set();
const colors = new Set();
// Greys (white and black included) appear in every palette; they aren't the brand's.
const isGrey = (hex) =>
  hex.slice(1, 3) === hex.slice(3, 5) && hex.slice(3, 5) === hex.slice(5, 7);
for (const [name, { sha256: expected }] of Object.entries(listing.files)) {
  const data = await fetchVerified(name, expected, {
    maxBytes: listing.files[name].bytes,
  });
  hashes.set(expected, `${BRAND_VERSION}/${name}`);
  if (name.endsWith(".svg")) {
    for (const match of data.toString("utf8").matchAll(/\sd="([^"]{24,})"/g))
      outlines.add(normalizeOutline(match[1]));
  }
  if (name === "tokens.json") {
    for (const match of data
      .toString("utf8")
      .matchAll(/"hex":\s*"(#[0-9a-fA-F]{6})"/g)) {
      const hex = match[1].toLowerCase();
      if (!isGrey(hex)) colors.add(hex);
    }
  }
}

// Favicons, app icons, OG cards and the logo, by the names sites and frameworks give them (Next.js's metadata files
// included, numbered or not: icon1.png, opengraph-image2.png), not every file that merely starts with "icon".
const ICON_NAME =
  /(^|\/)(favicon[^/]*|apple-touch-icon[^/]*|apple-icon(\d+|-\d+)?|android-chrome[^/]*|mstile[^/]*|icon(\d+|-\d+(x\d+)?)?|icon-maskable[^/]*|social-card[^/]*|og-image[^/]*|opengraph-image(\d+|-\d+)?|twitter-image(\d+|-\d+)?|skillplane-logo[^/]*|skillplane-mark[^/]*)\.(png|ico|svg|jpe?g|webp|gif)$/i;
// Docs pages (MD and MDX) can carry inline SVG, JSX styles and colours too.
const SOURCE = new Set([
  ".md",
  ".mdx",
  ".css",
  ".scss",
  ".svelte",
  ".ts",
  ".tsx",
  ".js",
  ".jsx",
  ".mjs",
  ".cjs",
  ".html",
  ".json",
  ".jsonc",
  ".webmanifest",
  ".svg",
]);
// #rgb, #rgba, #rrggbb and #rrggbbaa, but not a fragment link such as href="#ad5cf6".
const HEX =
  /(?<![\w&])#(?:[0-9a-fA-F]{8}|[0-9a-fA-F]{6}|[0-9a-fA-F]{3,4})(?![0-9a-zA-Z_-])/g;
// rgb() and rgba() with numeric channels (an optional + sign and decimals, rounded as CSS does), all comma-separated or all space-separated:
// rgb(173 92 246 / 26%), rgba(173, 92, 246, 0.3). Not a method or property call such as grid.rgb(173, 92, 246).
const RGB =
  /(?<!\.\s*)(?<![\w$])rgba?\(\s*(?:\+?(\d{1,3}(?:\.\d+)?)\s*,\s*\+?(\d{1,3}(?:\.\d+)?)\s*,\s*\+?(\d{1,3}(?:\.\d+)?)\s*(?=[,)])|\+?(\d{1,3}(?:\.\d+)?)\s+\+?(\d{1,3}(?:\.\d+)?)\s+\+?(\d{1,3}(?:\.\d+)?)\s*(?=[/)]))/gi;
// Link and url() values (href="./#id", an SVG paint server in url(#id)) aren't colours, even split across lines.
const FRAGMENT =
  /\b(?:xlink:)?href\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+)|\burl\(\s*(?:"[^"]*"|'[^']*'|[^)]*)\s*\)/gi;
// Markdown link and image destinations aren't colours either: inline ones, [text](#ad5cf6 "title") with any title
// quoting and one level of parentheses in the URL, and reference definitions, [accent]: #ad5cf6. A call such as
// formatters[mode]( "#ad5cf6") isn't a link: a destination is never empty and never starts with a quote. Only MD and MDX files have them.
const MARKDOWN_LINK =
  /\]\(\s*(?!["'`])(?:[^()\s]|\([^()\s]*\))+(?:\s+(?:"[^"]*"|'[^']*'|\([^)]*\)))?\s*\)|^[ \t]{0,3}\[[^\]\n]+\]:[ \t]*\S+(?:[ \t]+(?:"[^"\n]*"|'[^'\n]*'|\([^)\n]*\)))?[ \t]*$/gm;

const tracked = execFileSync("git", ["ls-files", "-z", "--", ...paths], {
  cwd: repoRoot,
  encoding: "utf8",
})
  .split("\0")
  .filter(Boolean);

const findings = [];
for (const file of tracked) {
  const full = join(repoRoot, file);
  // Only regular files: a tracked symlink or a submodule isn't a copy.
  if (!existsSync(full) || !lstatSync(full).isFile()) continue;
  const data = readFileSync(full);
  const same = hashes.get(createHash("sha256").update(data).digest("hex"));
  if (same) {
    findings.push({
      file,
      message: `a copy of skillplane brand file ${same}; scripts/brand.mjs writes it from the pinned version`,
    });
    continue;
  }
  if (ICON_NAME.test(file)) {
    findings.push({
      file,
      message:
        "a committed icon, logo or OG card; take it from the pinned brand version (scripts/brand.mjs)",
    });
    continue;
  }
  if (!SOURCE.has(extname(file).toLowerCase())) continue;
  const text = data.toString("utf8");
  // Outlines are compared over the whole file, so path data split across lines is still found.
  const normalizedText = normalizeOutline(text);
  if ([...outlines].some((outline) => normalizedText.includes(outline))) {
    findings.push({
      file,
      message:
        "the Skillplane mark or wordmark drawn inline; use the brand version's SVG (scripts/brand.mjs)",
    });
  }
  // Blank out fragment references (keeping line breaks) before looking for colours.
  const blank = (match) => match.replace(/[^\n]/g, " ");
  const markdown = [".md", ".mdx"].includes(extname(file).toLowerCase());
  const colourText = (markdown ? text.replace(MARKDOWN_LINK, blank) : text).replace(
    FRAGMENT,
    blank,
  );
  const lineAt = (index) => colourText.slice(0, index).split("\n").length;
  for (const match of colourText.matchAll(HEX)) {
    if (colors.has(expand(match[0]))) {
      findings.push({
        file,
        line: lineAt(match.index),
        message: `brand colour ${match[0]} hard-coded; use the --skillplane-* tokens`,
      });
    }
  }
  for (const match of colourText.matchAll(RGB)) {
    const channels = (
      match[1] !== undefined ? match.slice(1, 4) : match.slice(4, 7)
    ).map((channel) => Math.round(Number(channel)));
    if (channels.some((c) => c > 255)) continue;
    const hex = `#${channels.map((c) => c.toString(16).padStart(2, "0")).join("")}`;
    if (colors.has(hex)) {
      const shown = match[0].replace(/\s+/g, " ").trimEnd();
      findings.push({
        file,
        line: lineAt(match.index),
        message: `brand colour ${shown}…) hard-coded; use the --skillplane-* tokens (color-mix() for transparency)`,
      });
    }
  }
}

const level = warnOnly ? "warning" : "error";
for (const { file, line, message } of findings) {
  console.log(`::${level} file=${file}${line ? `,line=${line}` : ""}::${message}`);
}
if (findings.length > 0 && !warnOnly) {
  console.error(
    `${findings.length} brand ${findings.length === 1 ? "copy" : "copies"} in ${paths.join(", ")}`,
  );
  process.exit(1);
}
console.log(`skillplane brand copies: ${findings.length} in ${tracked.length} files`);

/** A CSS hex colour as #rrggbb (alpha dropped). */
function expand(hex) {
  const h = hex.toLowerCase();
  return h.length <= 5 ? `#${h[1]}${h[1]}${h[2]}${h[2]}${h[3]}${h[3]}` : h.slice(0, 7);
}

/** Path data with commas and runs of whitespace as single spaces, so reformatting doesn't hide a copy. */
function normalizeOutline(text) {
  return text.replace(/[\s,]+/g, " ").replace(/\s*([a-zA-Z])\s*/g, "$1");
}
