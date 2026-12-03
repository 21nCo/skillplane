import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";
import { register as registerLoader } from "node:module";
import { extname } from "node:path/posix";
import { fileURLToPath } from "node:url";
import { chromium } from "@playwright/test";
import { flattenTree } from "fumadocs-core/page-tree";
import { loader } from "fumadocs-core/source";
import { register } from "fumadocs-mdx/node";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { documentationNavigation } from "../lib/navigation-links.ts";

const [output, readmeLinksFile] = process.argv.slice(2);
assert.ok(
  output && readmeLinksFile,
  "Pass the external link report and README links paths.",
);

const site = new URL("https://skillplane.dev/docs");
const staticFileExtensions = new Set([
  ".avif",
  ".bmp",
  ".css",
  ".gif",
  ".htm",
  ".html",
  ".ico",
  ".jpeg",
  ".jpg",
  ".js",
  ".json",
  ".pdf",
  ".png",
  ".svg",
  ".txt",
  ".webp",
  ".woff",
  ".woff2",
  ".zip",
]);
// Next normally sets this value in its build. Use the same base for SSR here.
process.env.__NEXT_ROUTER_BASEPATH = site.pathname;
const { NextProvider } = await import("fumadocs-core/framework/next");
const { default: components } = await import("fumadocs-ui/mdx");

register({
  configPath: fileURLToPath(new URL("../source.config.ts", import.meta.url)),
  outDir: fileURLToPath(new URL("../.source/link-check", import.meta.url)),
  macro: false,
});
registerLoader("./load-docs-images.mjs", import.meta.url);
const { docs } = await import("../.source/server.ts");
const source = loader({ baseUrl: "/", source: docs.toFumadocsSource() });
assert.ok(source.getPage([]), "The docs landing page is missing.");

function DocumentationImage({ src, alt }) {
  const url = typeof src === "string" ? src : (src?.default ?? src)?.src;
  return createElement("img", { src: url, alt });
}

function renderDocumentation(content) {
  return renderToStaticMarkup(
    createElement(NextProvider, { Image: DocumentationImage }, content),
  );
}

function belongsToDocs(url) {
  return (
    url.host === site.host &&
    (url.pathname === site.pathname || url.pathname.startsWith(`${site.pathname}/`))
  );
}

async function checkXProfile(profile) {
  // X Publish verifies the public profile from clients that cannot load x.com.
  const embed = new URL("https://publish.x.com/oembed");
  embed.searchParams.set("url", profile);
  embed.searchParams.set("omit_script", "true");
  const response = await fetch(embed, {
    redirect: "error",
    signal: AbortSignal.timeout(10_000),
  });
  assert.equal(response.status, 200, `X Publish profile status for ${profile}`);
  const metadata = await response.json();
  assert.equal(metadata.url, profile, "X Publish returned an unexpected profile.");
}

function parseDocument(parser, markup) {
  return parser.evaluate((html) => {
    const document = new DOMParser().parseFromString(html, "text/html");
    return {
      anchors: [
        ...Array.from(document.querySelectorAll("[id]"), (element) => element.id),
        ...Array.from(document.querySelectorAll("a[name]"), (element) =>
          element.getAttribute("name"),
        ),
      ],
      links: Array.from(document.querySelectorAll("a[href]"), (element) =>
        element.getAttribute("href"),
      ),
    };
  }, markup);
}

function hasFragment(anchors, fragment) {
  if (!fragment || anchors.includes(fragment)) return true;
  const decoded = decodeURIComponent(fragment);
  return decoded.toLowerCase() === "top" || anchors.includes(decoded);
}

function hasDocumentationTarget(documents, target) {
  const path = target.pathname.slice(site.pathname.length);
  const fragment = target.hash.slice(1).split(":~:", 1)[0];
  const slugs = path.split("/").filter(Boolean).map(decodeURIComponent);
  const page = source.getPage(slugs);
  if (page) return hasFragment(documents.get(page.path).anchors, fragment);
  // Unmatched file URLs are outside the documentation page route check.
  return staticFileExtensions.has(extname(slugs.at(-1) ?? "").toLowerCase());
}

const external = new Set();
const profiles = new Set();
const broken = [];
const docPages = source.getPages();
const browser = await chromium.launch();
try {
  const parser = await browser.newPage({ offline: true });
  const layoutLinks = Object.entries(documentationNavigation).map(([name, link]) => ({
    name,
    ...link,
  }));
  const navigation = [
    ...flattenTree(source.getPageTree().children),
    ...layoutLinks,
  ].map((item) =>
    createElement(
      components.a,
      { href: item.url, external: item.external, key: item.$id ?? item.url },
      item.name,
    ),
  );
  const sidebar = await parseDocument(
    parser,
    renderDocumentation(createElement("nav", null, navigation)),
  );
  const rendered = await Promise.all(
    docPages.map(async (page) => {
      const markup = renderDocumentation(createElement(page.data.body, { components }));
      return [
        page.path,
        {
          url: new URL(
            page.url === "/" ? site.pathname : `${site.pathname}${page.url}`,
            site,
          ),
          ...(await parseDocument(parser, markup)),
        },
      ];
    }),
  );
  const documents = new Map(rendered);
  const readmeLinks = (await readFile(readmeLinksFile, "utf8"))
    .split(/\r?\n/)
    .filter(Boolean);
  const pages = [...documents.values()].map(({ url, links }) => ({
    url,
    label: url.pathname,
    links: new Set([...links, ...sidebar.links]),
  }));
  pages.push({
    url: new URL("https://www.npmjs.com/package/skillplane"),
    label: "packages/local-runtime/README.md",
    links: new Set(readmeLinks),
  });
  const localLinks = new Map();
  for (const { url, label, links } of pages) {
    for (const href of links) {
      const target = URL.parse(href, url);
      const reference = `${label}: ${href}`;
      if (!target) {
        broken.push(reference);
      } else if (target.protocol === "https:" || target.protocol === "http:") {
        if (belongsToDocs(target)) {
          const references = localLinks.get(target.href) ?? [];
          references.push(reference);
          localLinks.set(target.href, references);
          if (url.host !== site.host) external.add(target.href);
        } else if (
          url.host === site.host &&
          target.host === "x.com" &&
          target.href === documentationNavigation.x.url
        ) {
          profiles.add(target.href);
        } else {
          external.add(target.href);
        }
      }
    }
  }
  const invalid = [...localLinks].flatMap(([href, references]) => {
    try {
      if (hasDocumentationTarget(documents, new URL(href))) return [];
    } catch (error) {
      if (!(error instanceof URIError)) throw error;
    }
    return references;
  });
  broken.push(...invalid);
} finally {
  await browser.close();
}

assert.deepEqual(broken, [], "Unresolved documentation links");
await Promise.all([...profiles].map(checkXProfile));
const report = renderToStaticMarkup(
  createElement(
    "main",
    null,
    [...external]
      .sort((left, right) => left.localeCompare(right, "en"))
      .map((href) => createElement("a", { href, key: href }, "Link")),
  ),
);
await writeFile(output, report);
console.log(
  `Checked ${docPages.length} documentation pages and ${profiles.size} public profiles. Collected ${external.size} web links.`,
);
