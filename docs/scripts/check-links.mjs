import assert from "node:assert/strict";
import { readFile, stat, writeFile } from "node:fs/promises";
import { register as registerLoader } from "node:module";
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
const publicFiles = new URL("../public/", import.meta.url);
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

async function hasLocalTarget(parser, documents, target) {
  const path = target.pathname.slice(site.pathname.length);
  const slugs = path.split("/").filter(Boolean).map(decodeURIComponent);
  const anchor = decodeURIComponent(target.hash.slice(1).split(":~:", 1)[0]);
  const needsAnchor = anchor && anchor.toLowerCase() !== "top";
  const page = source.getPage(slugs);
  if (page) return !needsAnchor || documents.get(page.path).anchors.includes(anchor);

  const file = new URL(`.${path}`, publicFiles);
  if (
    !file.href.startsWith(publicFiles.href) ||
    !(await stat(file).catch(() => undefined))?.isFile()
  )
    return false;
  if (!needsAnchor || !/\.html?$/i.test(fileURLToPath(file))) return true;
  const { anchors } = await parseDocument(parser, await readFile(file, "utf8"));
  return anchors.includes(anchor);
}

const documents = new Map();
const external = new Set();
const broken = [];
const browser = await chromium.launch();
try {
  const parser = await browser.newPage({ offline: true });
  const navigation = flattenTree(source.getPageTree().children).map((item, index) =>
    createElement(
      components.a,
      { href: item.url, external: item.external, key: index },
      item.name,
    ),
  );
  const sidebar = await parseDocument(
    parser,
    renderDocumentation(createElement("nav", null, navigation)),
  );
  const navigationLinks = [...sidebar.links, ...Object.values(documentationNavigation)];
  for (const page of source.getPages()) {
    const markup = renderDocumentation(createElement(page.data.body, { components }));
    documents.set(page.path, {
      url: new URL(
        page.url === "/" ? site.pathname : `${site.pathname}${page.url}`,
        site,
      ),
      ...(await parseDocument(parser, markup)),
    });
  }
  const readmeLinks = (await readFile(readmeLinksFile, "utf8"))
    .split(/\r?\n/)
    .filter(Boolean);
  const pages = [...documents.values()].map(({ url, links }) => ({
    url,
    label: url.pathname,
    links: new Set([...links, ...navigationLinks]),
  }));
  pages.push({
    url: new URL("https://www.npmjs.com/package/skillplane"),
    label: "packages/local-runtime/README.md",
    links: new Set(readmeLinks),
  });
  for (const { url, label, links } of pages) {
    for (const href of links) {
      const target = URL.parse(href, url);
      if (target) {
        if (target.protocol !== "https:" && target.protocol !== "http:") continue;
        if (!belongsToDocs(target)) {
          external.add(target.href);
          continue;
        }
        try {
          if (await hasLocalTarget(parser, documents, target)) continue;
        } catch (error) {
          if (!(error instanceof URIError)) throw error;
        }
      }
      broken.push(`${label}: ${href}`);
    }
  }
} finally {
  await browser.close();
}

assert.deepEqual(broken, [], "Unresolved documentation links");
const report = renderToStaticMarkup(
  createElement(
    "main",
    null,
    [...external].sort().map((href) => createElement("a", { href, key: href }, "Link")),
  ),
);
await writeFile(output, report);
console.log(
  `Checked ${documents.size} documentation pages and collected ${external.size} web links.`,
);
