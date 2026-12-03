import assert from "node:assert/strict";
import { readFile, stat, writeFile } from "node:fs/promises";
import { register as registerLoader } from "node:module";
import { resolve } from "node:path";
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
const publicDirectory = fileURLToPath(publicFiles);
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

async function existingPublicFile(pathname) {
  if (pathname.split("/").some((part) => part === "." || part === ".."))
    return undefined;
  const file = resolve(publicDirectory, `.${pathname}`);
  if (
    file.startsWith(publicDirectory) &&
    (await stat(file).catch(() => undefined))?.isFile()
  )
    return file;
  return undefined;
}

// The docs Worker uses Cloudflare's default auto-trailing-slash HTML handling.
function publicHtmlRedirects(pathname) {
  if (/\/index(?:\.html)?$/.test(pathname)) {
    const folder = pathname.replace(/index(?:\.html)?$/, "");
    const page = folder.slice(0, -1);
    return [
      [`${folder}index.html`, folder],
      [`${page}.html`, page],
    ];
  }
  if (pathname.endsWith("/")) {
    const page = pathname.slice(0, -1);
    return [[`${page}.html`, page]];
  }
  if (pathname.endsWith(".html")) {
    const page = pathname.slice(0, -5);
    return [
      [pathname, page],
      [`${page}/index.html`, `${page}/`],
    ];
  }
  return [];
}

async function publicRedirect(from, to) {
  const file = await existingPublicFile(from);
  if (
    file &&
    !(await existingPublicFile(to)) &&
    (await findPublicFile(to, false)) === file
  )
    return file;
  return undefined;
}

async function findPublicFile(pathname, followRedirects = true) {
  const exact = await existingPublicFile(pathname);
  if (exact && pathname.endsWith("/index")) return exact;
  if (pathname.endsWith("/")) {
    const index = await existingPublicFile(`${pathname}index.html`);
    if (index) return index;
  }
  if (followRedirects) {
    for (const [from, to] of publicHtmlRedirects(pathname)) {
      const file = await publicRedirect(from, to);
      if (file) return file;
    }
  }
  const direct = exact ?? (await existingPublicFile(`${pathname}.html`));
  if (direct || !followRedirects) return direct;
  return publicRedirect(`${pathname}/index.html`, `${pathname}/`);
}

function hasFragment(anchors, fragment) {
  if (!fragment || anchors.includes(fragment)) return true;
  const decoded = decodeURIComponent(fragment);
  return decoded.toLowerCase() === "top" || anchors.includes(decoded);
}

async function hasLocalTarget(parser, documents, target) {
  const path = target.pathname.slice(site.pathname.length);
  const fragment = target.hash.slice(1).split(":~:", 1)[0];
  const assetPath = decodeURIComponent(path || "/").replace(/\/+/g, "/");
  let file = await findPublicFile(assetPath);
  const slashlessPath = path.replace(/\/+$/, "");
  if (!file && slashlessPath && slashlessPath !== path) {
    // OpenNext retries without the trailing slash when asset lookup falls through.
    file = await findPublicFile(decodeURIComponent(slashlessPath).replace(/\/+/g, "/"));
  }
  if (file) {
    if (!fragment || !/\.html?$/i.test(file)) return true;
    const { anchors } = await parseDocument(parser, await readFile(file, "utf8"));
    return hasFragment(anchors, fragment);
  }
  const slugs = path.split("/").filter(Boolean).map(decodeURIComponent);
  const page = source.getPage(slugs);
  return !!page && hasFragment(documents.get(page.path).anchors, fragment);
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
  const invalid = await Promise.all(
    [...localLinks].map(async ([href, references]) => {
      try {
        if (await hasLocalTarget(parser, documents, new URL(href))) return [];
      } catch (error) {
        if (!(error instanceof URIError)) throw error;
      }
      return references;
    }),
  );
  broken.push(...invalid.flat());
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
