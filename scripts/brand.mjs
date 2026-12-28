#!/usr/bin/env node
// Fetches the pinned Skillplane brand version from the 21n CDN and writes the files each surface builds from:
// - packages/ui/src/brand/: tokens.css and uifn.css (theme colours, type, radii) and marks.ts (the mark's SVGs);
// - app/static/: favicons, app icons and the web manifest;
// - mcp/src/assets/: the MCP Worker's favicons, icons, mark and theme colour (brand.ts);
// - docs/public/: the docs site's favicon, icons and marks.
// All of them are git-ignored: the brand files are published once per version on the CDN and never committed here.
//
// files.json is checked against the SHA-256 pinned below, and every other file against files.json, so a build only
// ever ships the published bytes. Verified downloads are cached in node_modules/.cache/skillplane-brand/, so each
// pin is downloaded once; the outputs are rewritten from the cache on every run and only when they change.
//
//   node scripts/brand.mjs
//
// SKILLPLANE_BRAND_SOURCE=<url or folder> reads the version from somewhere else (a local 21nCo/21n checkout's
// cms/content/skillplane/brand/v1/, for example); the checksums still have to match.
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

/** The pinned brand version and the SHA-256 of its files.json. Move to a new version deliberately, here. */
export const BRAND_VERSION = "v3";
export const FILES_JSON_SHA256 =
  "2b7afa4eb5dac5116aedf48190028deb4d20590f199d0f491c554d077bc055fd";
/** Where the version is published: production first, then the development CDN until production serves it. */
export const BRAND_SOURCES = [
  `https://cdn.21n.org/skillplane/brand/${BRAND_VERSION}/`,
  `https://cms-cdn.21n.dev/skillplane/brand/${BRAND_VERSION}/`,
];

const root = fileURLToPath(new URL("..", import.meta.url));

/** Brand file, by its name in the version, to the paths (from the repository root) it is written to. */
export const BRAND_OUTPUTS = {
  "tokens.css": ["packages/ui/src/brand/tokens.css"],
  "uifn.css": ["packages/ui/src/brand/uifn.css"],
  "favicon.ico": [
    "app/static/favicon.ico",
    "mcp/src/assets/favicon.ico",
    "docs/public/favicon.ico",
  ],
  "favicon.svg": ["app/static/favicon.svg"],
  "favicon-16x16.png": ["app/static/favicon-16x16.png"],
  "favicon-32x32.png": [
    "app/static/favicon-32x32.png",
    "mcp/src/assets/favicon-32x32.png",
  ],
  "apple-touch-icon.png": [
    "app/static/apple-touch-icon.png",
    "mcp/src/assets/apple-touch-icon.png",
    "docs/public/apple-icon.png",
  ],
  "icon-192.png": ["app/static/icon-192.png", "mcp/src/assets/icon-192.png"],
  "icon-512.png": [
    "app/static/icon-512.png",
    "mcp/src/assets/icon-512.png",
    "docs/public/icon.png",
  ],
  "icon-maskable-512.png": ["app/static/icon-maskable-512.png"],
  "mark-light-512.png": ["mcp/src/assets/skillplane-mark.png"],
  "mark-dark.svg": ["docs/public/skillplane-mark-dark.svg"],
  "mark-light.svg": ["docs/public/skillplane-mark-light.svg"],
};

/** Files read to generate outputs, rather than copied. */
const READ_ONLY = ["tokens.json", "mark-dark.svg", "mark-light.svg"];

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1]))
  await main();

/** The pinned version's files.json, verified against FILES_JSON_SHA256. */
export async function brandListing() {
  const listing = JSON.parse(
    (
      await fetchVerified("files.json", FILES_JSON_SHA256, { maxBytes: 1024 * 1024 })
    ).toString("utf8"),
  );
  if (listing.product !== "skillplane" || listing.version !== BRAND_VERSION) {
    throw new Error(
      `files.json describes ${listing.product} ${listing.version}, not skillplane ${BRAND_VERSION}`,
    );
  }
  return listing;
}

async function main() {
  const listing = await brandListing();
  const files = new Map();
  for (const name of new Set([...Object.keys(BRAND_OUTPUTS), ...READ_ONLY])) {
    const expected = listing.files?.[name]?.sha256;
    if (!expected) throw new Error(`skillplane brand ${BRAND_VERSION} has no ${name}`);
    files.set(
      name,
      await fetchVerified(name, expected, { maxBytes: listing.files[name].bytes }),
    );
  }

  let written = 0;
  for (const [name, targets] of Object.entries(BRAND_OUTPUTS)) {
    for (const target of targets)
      written += writeIfChanged(target, files.get(name)) ? 1 : 0;
  }
  const tokens = JSON.parse(files.get("tokens.json").toString("utf8"));
  const canvas = tokens.color.ui.dark.canvas.$value.hex;
  written += writeIfChanged(
    "app/static/site.webmanifest",
    `${JSON.stringify(manifest("Skillplane", canvas), null, 2)}\n`,
  )
    ? 1
    : 0;
  written += writeIfChanged(
    "packages/ui/src/brand/marks.ts",
    marksModule(files, canvas),
  )
    ? 1
    : 0;
  written += writeIfChanged("mcp/src/assets/brand.ts", mcpModule(canvas)) ? 1 : 0;
  console.log(
    `skillplane brand ${BRAND_VERSION}: ${written} file${written === 1 ? "" : "s"} updated`,
  );
}

function manifest(name, canvas) {
  return {
    name,
    short_name: "Skillplane",
    start_url: "/",
    display: "standalone",
    background_color: canvas,
    theme_color: canvas,
    icons: [
      { src: "/icon-192.png", sizes: "192x192", type: "image/png" },
      { src: "/icon-512.png", sizes: "512x512", type: "image/png" },
      {
        src: "/icon-maskable-512.png",
        sizes: "512x512",
        type: "image/png",
        purpose: "maskable",
      },
    ],
  };
}

/** The mark's SVGs (without their title, label and size) and the theme colour, as a TypeScript module. */
export function marksModule(files, canvas) {
  const clean = (name) =>
    files
      .get(name)
      .toString("utf8")
      .trim()
      .replace(/<title>[^<]*<\/title>/, "")
      .replace(
        / role="img" aria-label="[^"]*"/,
        ' aria-hidden="true" focusable="false"',
      )
      .replace(/ width="[^"]*" height="[^"]*"/, "");
  return `// Generated by scripts/brand.mjs from skillplane brand ${BRAND_VERSION} (files.json sha256 ${FILES_JSON_SHA256}). Do not edit.

/** The mark for dark backgrounds. Its gradient id is skillplane-mark-gradient-dark. */
export const MARK_DARK_SVG = ${JSON.stringify(clean("mark-dark.svg"))};

/** The mark for light backgrounds. Its gradient id is skillplane-mark-gradient-light. */
export const MARK_LIGHT_SVG = ${JSON.stringify(clean("mark-light.svg"))};

/** The browser chrome's colour: the dark canvas. */
export const THEME_COLOR = ${JSON.stringify(canvas)};
`;
}

/** The MCP Worker's theme colour, as a TypeScript module (the MCP Worker doesn't depend on @skillplane/ui). */
function mcpModule(canvas) {
  return `// Generated by scripts/brand.mjs from skillplane brand ${BRAND_VERSION} (files.json sha256 ${FILES_JSON_SHA256}). Do not edit.

/** The browser chrome's colour: the dark canvas. */
export const THEME_COLOR = ${JSON.stringify(canvas)};
`;
}

function sha256(data) {
  return createHash("sha256").update(data).digest("hex");
}

/**
 * A brand file with the expected SHA-256: from the cache, else from the first source that has it (a URL or a folder).
 * Defaults: SKILLPLANE_BRAND_SOURCE or BRAND_SOURCES, cached under node_modules/.cache/skillplane-brand/.
 * A download is cut off once it passes `maxBytes` (default 16 MiB), so a bad response can't exhaust memory.
 */
export async function fetchVerified(name, expected, options = {}) {
  const cacheDir =
    options.cacheDir ??
    join(root, "node_modules/.cache/skillplane-brand", BRAND_VERSION);
  const cache = join(cacheDir, `${expected}-${name}`);
  // A cache entry is used only when it is a small enough regular file with the expected hash; anything else (too
  // big, unreadable, wrong bytes) is a miss, and a verified download replaces it.
  try {
    const limit = options.maxBytes ?? 16 * 1024 * 1024;
    const stats = statSync(cache);
    if (stats.isFile() && stats.size <= limit) {
      const cached = readFileSync(cache);
      if (sha256(cached) === expected) return cached;
    }
  } catch {
    // No cache entry, or one that can't be read.
  }
  const sources =
    options.sources ??
    (process.env.SKILLPLANE_BRAND_SOURCE
      ? [process.env.SKILLPLANE_BRAND_SOURCE]
      : BRAND_SOURCES);
  const failures = [];
  for (const source of sources) {
    try {
      const data = /^https?:\/\//.test(source)
        ? await fetchBytes(
            new URL(name, source.endsWith("/") ? source : `${source}/`),
            options.maxBytes ?? 16 * 1024 * 1024,
          )
        : // A folder relative to the repository root, wherever the script runs from (Turbo runs it per package).
          readFileSync(join(resolve(root, source), name));
      const actual = sha256(data);
      if (actual === expected) {
        // The bytes are verified; caching them is a convenience that must never fail the build.
        try {
          writeAtomically(cache, data);
        } catch {
          // An unwritable cache (a folder in the way, a read-only disk): download again next time.
        }
        return data;
      }
      failures.push(`${source}: ${name} has sha256 ${actual}, expected ${expected}`);
    } catch (error) {
      failures.push(
        `${source}: ${name}: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }
  throw new Error(
    `Could not get skillplane brand ${BRAND_VERSION} ${name}:\n  ${failures.join("\n  ")}`,
  );
}

async function fetchBytes(url, maxBytes) {
  const controller = new AbortController();
  const timer = setTimeout(
    () => controller.abort(new Error("timed out after 15 s")),
    15_000,
  );
  try {
    const response = await fetch(url, { signal: controller.signal, redirect: "error" });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    // content-length counts encoded bytes; only an unencoded response can be judged by it up front.
    const encoding = (
      response.headers.get("content-encoding") ?? "identity"
    ).toLowerCase();
    const declared = Number(response.headers.get("content-length"));
    if (encoding === "identity" && declared > maxBytes) {
      throw new Error(`${declared} bytes, more than the expected ${maxBytes}`);
    }
    const chunks = [];
    let total = 0;
    for await (const chunk of response.body ?? []) {
      total += chunk.byteLength;
      if (total > maxBytes) throw new Error(`more than the expected ${maxBytes} bytes`);
      chunks.push(chunk);
    }
    return Buffer.concat(chunks);
  } catch (error) {
    // Stop the request (and any body still streaming) before the next source is tried.
    controller.abort();
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

/** Writes through a temporary file and a rename, so a build reading the file in parallel never sees half of it. */
function writeAtomically(path, data) {
  mkdirSync(join(path, ".."), { recursive: true });
  const temporary = `${path}.${process.pid}.${Date.now()}.tmp`;
  writeFileSync(temporary, data);
  try {
    renameSync(temporary, path);
  } catch (error) {
    rmSync(temporary, { force: true });
    throw error;
  }
}

function writeIfChanged(relativePath, data) {
  const path = join(root, relativePath);
  const bytes = typeof data === "string" ? Buffer.from(data) : data;
  if (existsSync(path) && readFileSync(path).equals(bytes)) return false;
  writeAtomically(path, bytes);
  return true;
}
