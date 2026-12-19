// Checks the links on the rendered documentation against a local copy of the docs Worker.
// Every target is requested from the Worker itself (the pinned workerd and OpenNext build),
// so page routes, trailing-slash redirects and public asset matching follow the runtime's
// own behaviour rather than a second router kept here. Fragments are checked in Chromium.
import { spawn } from "node:child_process";
import { readFileSync, readdirSync } from "node:fs";
import { createRequire } from "node:module";
import { createServer } from "node:net";
import { join, relative, sep } from "node:path";
import { loader } from "fumadocs-core/source";

const linkSelector =
  'a[href], area[href], img[src], img[srcset], picture source[srcset], link[href][rel~="icon"], link[href][rel="apple-touch-icon"]';

/** Fumadocs page URLs ("/", "/setup", ...) for the content folder, from Fumadocs' own loader. */
export function documentationPageUrls(contentDir) {
  const files = [];
  for (const entry of readdirSync(contentDir, {
    recursive: true,
    withFileTypes: true,
  })) {
    if (!entry.isFile()) continue;
    const path = relative(contentDir, join(entry.parentPath, entry.name))
      .split(sep)
      .join("/");
    if (/\.mdx?$/.test(entry.name))
      files.push({ type: "page", path, data: { title: path } });
    else if (entry.name === "meta.json") {
      files.push({
        type: "meta",
        path,
        data: JSON.parse(readFileSync(join(entry.parentPath, entry.name), "utf8")),
      });
    }
  }
  return loader({ baseUrl: "/", source: { files } })
    .getPages()
    .map((page) => page.url);
}

/**
 * The compatibility date for a local run: the Worker's own date, or the newest date the
 * pinned workerd binary supports when the configured date is newer than that binary.
 */
export function localCompatibilityDate(configuredDate, cwd) {
  const wrangler = createRequire(join(cwd, "package.json")).resolve(
    "wrangler/package.json",
  );
  const { compatibilityDate } = createRequire(wrangler)("workerd");
  return configuredDate > compatibilityDate ? compatibilityDate : configuredDate;
}

async function freePort() {
  const server = createServer();
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  await new Promise((resolve) => server.close(resolve));
  return port;
}

/**
 * Runs `cleanup` (closing the browser and stopping the Worker) before exiting on Ctrl-C or
 * SIGTERM, since wrangler's own process group does not receive the terminal's signal.
 * Returns a function that removes the handlers.
 */
export function cleanUpOnSignal(cleanup) {
  const onSignal = (signal) => {
    Promise.resolve()
      .then(cleanup)
      .finally(() => process.exit(signal === "SIGINT" ? 130 : 143));
  };
  process.once("SIGINT", onSignal);
  process.once("SIGTERM", onSignal);
  return () => {
    process.off("SIGINT", onSignal);
    process.off("SIGTERM", onSignal);
  };
}

/** Starts `wrangler dev` for the Worker in `cwd` and resolves once it answers requests. */
export async function startLocalWorker({
  cwd,
  wranglerFrom = cwd,
  compatibilityDate,
  readyPath = "/",
  timeoutMs = 60_000,
}) {
  const port = await freePort();
  const args = [
    "dev",
    "--ip",
    "127.0.0.1",
    "--port",
    String(port),
    "--show-interactive-dev-session=false",
  ];
  if (compatibilityDate) args.push("--compatibility-date", compatibilityDate);
  const wrangler = join(
    createRequire(join(wranglerFrom, "package.json")).resolve("wrangler/package.json"),
    "..",
    "bin",
    "wrangler.js",
  );
  const child = spawn(process.execPath, [wrangler, ...args], {
    cwd,
    detached: true,
    env: { ...process.env, WRANGLER_SEND_METRICS: "false", CI: "true" },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let output = "";
  child.stdout.on("data", (chunk) => (output += chunk));
  child.stderr.on("data", (chunk) => (output += chunk));
  // wrangler and workerd run in their own process group: signal the whole group, even
  // after the launcher itself has exited, and wait until no member is left.
  const groupAlive = () => {
    try {
      process.kill(-child.pid, 0);
      return true;
    } catch {
      return false;
    }
  };
  const signalGroup = (signal) => {
    try {
      process.kill(-child.pid, signal);
    } catch {
      // already gone
    }
  };
  const stop = async () => {
    signalGroup("SIGTERM");
    const killAt = Date.now() + 10_000;
    // A group holding only unreaped zombies still answers kill(0); give up after SIGKILL.
    const giveUpAt = killAt + 5_000;
    while (groupAlive() && Date.now() < giveUpAt) {
      if (Date.now() > killAt) signalGroup("SIGKILL");
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    if (groupAlive()) signalGroup("SIGKILL");
  };
  // Until the caller has the Worker (and its own cleanUpOnSignal), an interrupt during
  // startup stops the group here; startup then waits for the handler's exit.
  let interrupted = false;
  const removeStartupHandlers = cleanUpOnSignal(async () => {
    interrupted = true;
    await stop();
  });
  // Never settles: the signal handler ends the process once the Worker has stopped.
  const waitForInterruptExit = () => new Promise((resolve) => void resolve);
  const failStartup = async (message) => {
    await stop();
    if (interrupted) await waitForInterruptExit();
    removeStartupHandlers();
    throw new Error(`${message}:\n${output}`);
  };
  const origin = `http://127.0.0.1:${port}`;
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (interrupted) await waitForInterruptExit();
    if (child.exitCode !== null) return failStartup("wrangler dev exited early");
    try {
      const response = await fetch(origin + readyPath, {
        redirect: "manual",
        signal: AbortSignal.timeout(Math.max(1, deadline - Date.now())),
      });
      await response.body?.cancel();
      if (interrupted) await waitForInterruptExit();
      removeStartupHandlers();
      return { origin, stop };
    } catch {
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
  }
  return failStartup(`wrangler dev did not answer within ${timeoutMs} ms`);
}

/**
 * Requests a URL from the Worker, following its redirects the way a browser would.
 * `fragment` is set when a redirect's Location carries its own fragment (which then
 * replaces the link's fragment); otherwise it is undefined and the link's fragment stays.
 */
export async function resolveTarget(url, origin, localize = (next) => next) {
  let current = new URL(url);
  current.hash = "";
  let fragment;
  for (let hop = 0; hop <= 10; hop += 1) {
    const response = await fetch(current, { redirect: "manual" });
    await response.body?.cancel();
    const location = response.headers.get("location");
    if ([301, 302, 303, 307, 308].includes(response.status) && location) {
      const next = localize(new URL(location, current));
      if (location.includes("#")) fragment = next.hash.slice(1);
      next.hash = "";
      if (next.origin !== origin)
        return { ok: false, reason: `redirects off the docs Worker to ${next.href}` };
      current = next;
      continue;
    }
    if (response.status !== 200)
      return { ok: false, reason: `status ${response.status}` };
    return {
      ok: true,
      url: current,
      fragment,
      html: /text\/html/i.test(response.headers.get("content-type") ?? ""),
    };
  }
  return { ok: false, reason: "too many redirects" };
}

/**
 * Crawls the rendered documentation from `seeds` (paths under `basePath`) and returns one
 * failure per broken link. Links to `publicOrigin` + `basePath` are checked locally; links
 * elsewhere (other sites, the site root outside the docs) are left to their own checks.
 */
export async function checkRenderedLinks({
  browser,
  origin,
  basePath,
  seeds,
  publicOrigin,
}) {
  const failures = [];
  const targets = new Map();
  const fragments = new Map();
  const crawled = new Set();
  const queue = [];
  const page = await browser.newPage();
  const fragmentPage = await browser.newPage();
  let fragmentDocument = "";
  const underBase = (url) =>
    url.pathname === basePath || url.pathname.startsWith(`${basePath}/`);
  const inScope = (url) => url.origin === origin && underBase(url);
  // Public docs URLs (either scheme, so protocol-relative links resolved on the local
  // http origin count too) are checked against the local Worker.
  const publicHost = publicOrigin ? new URL(publicOrigin).host : null;
  const localize = (href) => {
    const url = new URL(href);
    if (url.host === publicHost && /^https?:$/.test(url.protocol) && underBase(url)) {
      return new URL(url.pathname + url.search + url.hash, origin);
    }
    return url;
  };
  const checkFragment = async (documentUrl, fragment) => {
    const key = `${documentUrl}#${fragment}`;
    if (!fragments.has(key)) {
      if (fragmentDocument !== documentUrl) {
        await fragmentPage.goto(documentUrl, { waitUntil: "load" });
        fragmentDocument = documentUrl;
      }
      // Let Chromium resolve the fragment (percent-decoding, id and named anchors) via :target.
      const found = await fragmentPage.evaluate((hash) => {
        location.hash = hash;
        let decoded = hash.slice(1);
        try {
          decoded = decodeURIComponent(decoded);
        } catch {
          // keep the raw fragment
        }
        return (
          document.querySelector(":target") !== null || decoded.toLowerCase() === "top"
        );
      }, `#${fragment}`);
      fragments.set(key, found);
    }
    return fragments.get(key);
  };
  const checkTarget = async (url, { page: mustBePage = false } = {}) => {
    const linkFragment = url.hash.slice(1);
    url.hash = "";
    const key = url.href;
    if (!targets.has(key)) targets.set(key, await resolveTarget(key, origin, localize));
    const result = targets.get(key);
    if (!result.ok) return result.reason;
    if (mustBePage && !(result.html && inScope(result.url))) {
      return "not a documentation page";
    }
    const fragment = result.fragment ?? linkFragment;
    if (result.html && inScope(result.url) && !crawled.has(result.url.href)) {
      crawled.add(result.url.href);
      queue.push(result.url.href);
    }
    if (fragment && result.html && !(await checkFragment(result.url.href, fragment))) {
      return `no element for fragment #${fragment}`;
    }
    return null;
  };
  for (const seed of seeds) {
    const reason = await checkTarget(new URL(seed, origin), { page: true });
    if (reason) failures.push({ page: "(documentation source)", href: seed, reason });
  }
  while (queue.length > 0) {
    const pageUrl = queue.shift();
    await page.goto(pageUrl, { waitUntil: "load" });
    // Each link as written, with the base URL Chromium resolves it against (<base> included).
    const links = await page.locator(linkSelector).evaluateAll((elements) =>
      elements.flatMap((element) => {
        const values = [element.getAttribute("href") ?? element.getAttribute("src")];
        const srcset = element.getAttribute("srcset");
        if (srcset) {
          for (const candidate of srcset.split(","))
            values.push(candidate.trim().split(/\s+/)[0]);
        }
        return values.filter(Boolean).map((raw) => [raw, element.baseURI]);
      }),
    );
    const seen = new Set();
    for (const [raw, base] of links) {
      if (seen.has(`${raw} ${base}`)) continue;
      seen.add(`${raw} ${base}`);
      let url;
      try {
        url = localize(new URL(raw, base).href);
      } catch {
        failures.push({ page: pageUrl, href: raw, reason: "invalid URL" });
        continue;
      }
      if (!inScope(url)) continue;
      const reason = await checkTarget(url);
      if (reason) failures.push({ page: pageUrl, href: raw, reason });
    }
  }
  await page.close();
  await fragmentPage.close();
  return { failures, pages: [...crawled] };
}
