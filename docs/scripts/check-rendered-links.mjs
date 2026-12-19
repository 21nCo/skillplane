// Runs the built docs Worker locally (`opennextjs-cloudflare build` first) and checks every
// rendered page, navigation link, heading fragment and public file link under /docs.
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { chromium } from "@playwright/test";
import { DOCS_BASE_PATH, DOCS_ORIGIN } from "../lib/canonical.mjs";
import {
  checkRenderedLinks,
  cleanUpOnSignal,
  documentationPageUrls,
  localCompatibilityDate,
  startLocalWorker,
} from "./rendered-links.mjs";

const docsDir = fileURLToPath(new URL("..", import.meta.url));
const wranglerConfig = readFileSync(
  new URL("../wrangler.jsonc", import.meta.url),
  "utf8",
);
const configuredDate = /"compatibility_date"\s*:\s*"([^"]+)"/.exec(wranglerConfig)?.[1];
if (!configuredDate) throw new Error("docs/wrangler.jsonc has no compatibility_date.");

const seeds = [
  DOCS_BASE_PATH,
  ...documentationPageUrls(
    fileURLToPath(new URL("../content/docs", import.meta.url)),
  ).map((url) => DOCS_BASE_PATH + (url === "/" ? "" : url)),
];
const compatibilityDate = localCompatibilityDate(configuredDate, docsDir);
if (compatibilityDate !== configuredDate) {
  console.log(
    `The pinned workerd supports dates up to ${compatibilityDate}; running the check at that date.`,
  );
}

const worker = await startLocalWorker({
  cwd: docsDir,
  compatibilityDate,
  readyPath: DOCS_BASE_PATH,
});
let browser;
let interrupted = false;
const stopWorker = worker.stop;
const removeSignalHandlers = cleanUpOnSignal(async () => {
  interrupted = true;
  try {
    await browser?.close();
  } finally {
    await stopWorker();
  }
});
try {
  // Playwright's own signal handlers would kill Chromium before it can close.
  browser = await chromium.launch({ handleSIGINT: false, handleSIGTERM: false });
  try {
    const { failures, pages } = await checkRenderedLinks({
      browser,
      origin: worker.origin,
      basePath: DOCS_BASE_PATH,
      seeds,
      publicOrigin: DOCS_ORIGIN,
    });
    console.log(`Checked links on ${pages.length} rendered documentation pages.`);
    for (const failure of failures) {
      console.error(`${failure.page}: ${failure.href} (${failure.reason})`);
    }
    if (failures.length > 0) process.exitCode = 1;
  } catch (error) {
    // Closing the browser on Ctrl-C aborts the crawl; the signal handler sets the exit code.
    if (!interrupted) throw error;
  } finally {
    await browser.close();
  }
} finally {
  removeSignalHandlers();
  await worker.stop();
}
