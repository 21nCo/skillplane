import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";
import { chromium } from "@playwright/test";
import {
  checkRenderedLinks,
  cleanUpOnSignal,
  documentationPageUrls,
  localCompatibilityDate,
  resolveTarget,
  startLocalWorker,
} from "../scripts/rendered-links.mjs";

const docsDir = fileURLToPath(new URL("..", import.meta.url));
const configuredDate = /"compatibility_date"\s*:\s*"([^"]+)"/.exec(
  readFileSync(join(docsDir, "wrangler.jsonc"), "utf8"),
)[1];

// Each link on the fixture landing page, and whether the check should accept it. `null`
// means "whatever the pinned runtime does": the test compares the check with the runtime.
const cases = [
  ["/docs/guide#overview", true],
  ["/docs/guide#missing", false],
  ["/docs/guide#missing%20heading", false],
  ["/docs/guide#r%C3%A9sum%C3%A9", true],
  ["/docs/guide#named-anchor", true],
  ["/docs/guide.html#overview", true],
  ["/docs/guide/index/#overview", null],
  ["/docs/guide/index//#overview", null],
  ["/docs/guide/index%2F#overview", false],
  ["/docs/guides/migrate-v1.1", true],
  ["/docs/guides/migrate-v1.2#steps", false],
  ["/docs/test-icon.png", true],
  ["/docs/test-icon.png%2F", false],
  ["/docs/missing-icon.png", false],
  ["/docs/files/test-download.pdf", true],
  ["/docs/files%2F/test-download.pdf", null],
  ["/docs/shadow/index", true],
  ["/docs/old-guide#overview", false],
  ["/docs/moved-guide#missing", true],
  ["/docs/missing-srcset.png", false],
  ["/docs/missing-srcset-tight.png", false],
  ["//docs.example.test/docs/missing-protocol-relative", false],
  ["/docs/to-public-guide#overview", true],
  ["/docsearch", true],
  ["#top", true],
  ["https://docs.example.test/docs/missing-elsewhere", false],
  ["https://docs.example.test/docs/guide#overview", true],
  ["/outside-the-docs", true],
];

const fixtureFiles = {
  "docs/index.html": `<!doctype html><title>Fixture</title>${cases
    .filter(([href]) => !href.startsWith("/docs/missing-srcset"))
    .map(([href]) => `<a href="${href}">link</a>`)
    .join(
      "",
    )}<img src="/docs/test-icon.png" srcset="/docs/test-icon.png 1x, /docs/missing-srcset.png 2x,/docs/missing-srcset-tight.png 3x" alt="">
    <img srcset="data:image/svg+xml,%3Csvg%20xmlns='http://www.w3.org/2000/svg'%20width='1'%20height='1'/%3E#,/docs/missing-data-srcset.png 1x" alt="">`,
  "docs/guide.html":
    '<!doctype html><title>Guide</title><h2 id="overview">Overview</h2><h2 id="résumé">Résumé</h2><a name="named-anchor"></a>',
  "docs/guides/migrate-v1.1.html":
    "<!doctype html><title>Migrate</title><p>Dotted route</p>",
  "docs/test-icon.png": "test-icon",
  "docs/files/test-download.pdf": "test-download",
  // A real file shadows the redirect /docs/shadow/index would otherwise get from shadow.html.
  "docs/shadow/index": "real file",
  "docs/shadow.html": "<!doctype html><title>Shadow</title><p>HTML page</p>",
};

let fixtureDir;
let worker;
let browser;
let removeSignalHandlers;

before(async () => {
  fixtureDir = mkdtempSync(join(tmpdir(), "skillplane-docs-links-"));
  for (const [path, body] of Object.entries(fixtureFiles)) {
    mkdirSync(dirname(join(fixtureDir, "public", path)), { recursive: true });
    writeFileSync(join(fixtureDir, "public", path), body);
  }
  // Same shape as the docs Worker: public files first, then the Worker's own 404.
  writeFileSync(
    join(fixtureDir, "worker.mjs"),
    `export default {
      fetch(request) {
        const { pathname } = new URL(request.url);
        // Redirects whose Location carries its own fragment, which replaces the link's.
        if (pathname === "/docs/old-guide") return Response.redirect(new URL("/docs/guide#missing", request.url), 301);
        // A redirect to the public docs URL, which the check maps back to this Worker.
        if (pathname === "/docs/to-public-guide") return Response.redirect("https://docs.example.test/docs/guide", 301);
        if (pathname === "/docs/moved-guide") return Response.redirect(new URL("/docs/guide#overview", request.url), 301);
        return new Response("<!doctype html><title>Missing</title>", { status: 404, headers: { "content-type": "text/html" } });
      },
    };`,
  );
  writeFileSync(
    join(fixtureDir, "wrangler.json"),
    JSON.stringify({
      name: "skillplane-docs-links-fixture",
      main: "worker.mjs",
      compatibility_date: localCompatibilityDate(configuredDate, docsDir),
      assets: { binding: "ASSETS", directory: "./public" },
    }),
  );
  worker = await startLocalWorker({
    cwd: fixtureDir,
    wranglerFrom: docsDir,
    readyPath: "/docs/",
  });
  removeSignalHandlers = cleanUpOnSignal(async () => {
    await browser?.close();
    await worker?.stop();
  });
  browser = await chromium.launch({ handleSIGINT: false, handleSIGTERM: false });
});

after(async () => {
  removeSignalHandlers?.();
  await browser?.close();
  await worker?.stop();
  if (fixtureDir) rmSync(fixtureDir, { recursive: true, force: true });
});

test("the check agrees with the pinned runtime on every fixture link", async () => {
  const { failures, pages } = await checkRenderedLinks({
    browser,
    origin: worker.origin,
    basePath: "/docs",
    seeds: ["/docs/"],
    publicOrigin: "https://docs.example.test",
  });
  const failed = new Map(failures.map((failure) => [failure.href, failure.reason]));
  for (const [href, expected] of cases) {
    let accepted = expected;
    if (accepted === null) {
      const url = new URL(href, worker.origin);
      const result = await resolveTarget(url.href, worker.origin);
      accepted = result.ok;
    }
    assert.equal(
      !failed.has(href),
      accepted,
      `${href}: ${failed.get(href) ?? "accepted"}`,
    );
  }
  const known = new Set(cases.map(([href]) => href));
  for (const failure of failures)
    assert.ok(known.has(failure.href), `unexpected failure ${failure.href}`);
  assert.ok(pages.some((page) => page.endsWith("/docs/guide")));
});

test("a real public file is served instead of the HTML page's redirect", async () => {
  const response = await fetch(`${worker.origin}/docs/shadow/index`, {
    redirect: "manual",
  });
  assert.equal(response.status, 200);
  assert.equal(await response.text(), "real file");
});

test("page URLs come from the Fumadocs source, including the landing and nested guides", () => {
  const urls = documentationPageUrls(join(docsDir, "content", "docs"));
  assert.ok(urls.includes("/"));
  assert.ok(urls.includes("/guides/add-context"));
  assert.ok(urls.includes("/reference/workspace-repository"));
});
