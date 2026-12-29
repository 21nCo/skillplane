import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { createServer } from "node:http";
import { gzipSync } from "node:zlib";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import {
  BRAND_OUTPUTS,
  BRAND_SOURCES,
  BRAND_VERSION,
  fetchVerified,
  marksModule,
} from "./brand.mjs";

const sha256 = (data) => createHash("sha256").update(data).digest("hex");

function scratch() {
  const dir = mkdtempSync(join(tmpdir(), "skillplane-brand-test-"));
  return { dir, done: () => rmSync(dir, { recursive: true, force: true }) };
}

test("pins one version, production first and the development CDN as the fallback", () => {
  assert.match(BRAND_VERSION, /^v[1-9][0-9]*$/);
  assert.deepEqual(BRAND_SOURCES, [
    `https://cdn.21n.org/skillplane/brand/${BRAND_VERSION}/`,
    `https://cms-cdn.21n.dev/skillplane/brand/${BRAND_VERSION}/`,
  ]);
});

test("writes every icon set the repository used to commit, and the UI tokens", () => {
  const targets = Object.values(BRAND_OUTPUTS).flat();
  for (const path of [
    "packages/ui/src/brand/tokens.css",
    "packages/ui/src/brand/uifn.css",
    "app/static/favicon.ico",
    "app/static/icon-512.png",
    "mcp/src/assets/icon-512.png",
    "mcp/src/assets/skillplane-mark.png",
    "docs/public/favicon.ico",
    "docs/public/icon.png",
  ]) {
    assert.ok(targets.includes(path), path);
  }
  // Every output is git-ignored, so the brand files are never committed again.
  const ignored = readFileSync(new URL("../.gitignore", import.meta.url), "utf8");
  for (const path of targets) {
    assert.ok(
      ignored.includes(`/${path}`) ||
        ignored
          .split("\n")
          .some((line) => line.endsWith("/") && `/${path}`.startsWith(line)),
      `${path} is not git-ignored`,
    );
  }
});

test("takes a file only with the expected checksum, from the first source that has it", async () => {
  const bad = scratch();
  const good = scratch();
  const cache = scratch();
  try {
    writeFileSync(join(bad.dir, "tokens.css"), "tampered");
    writeFileSync(join(good.dir, "tokens.css"), ":root {}\n");
    const expected = sha256(":root {}\n");
    const data = await fetchVerified("tokens.css", expected, {
      sources: [bad.dir, good.dir],
      cacheDir: cache.dir,
    });
    assert.equal(data.toString("utf8"), ":root {}\n");
    // Cached: no source is read the second time.
    const again = await fetchVerified("tokens.css", expected, {
      sources: [],
      cacheDir: cache.dir,
    });
    assert.equal(again.toString("utf8"), ":root {}\n");
    await assert.rejects(
      fetchVerified("tokens.css", sha256("other"), {
        sources: [bad.dir],
        cacheDir: cache.dir,
      }),
      /has sha256 .* expected/,
    );
  } finally {
    bad.done();
    good.done();
    cache.done();
  }
});

test("generates the marks module without titles, labels or fixed sizes", () => {
  const svg = (scheme) =>
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="5 16.5 54 30" width="108" height="60" role="img" aria-label="Skillplane"><title>Skillplane</title><path fill="url(#skillplane-mark-gradient-${scheme})" d="M0 0"/></svg>\n`;
  const files = new Map([
    ["mark-dark.svg", Buffer.from(svg("dark"))],
    ["mark-light.svg", Buffer.from(svg("light"))],
  ]);
  const module = marksModule(files, "#0b0810");
  assert.match(
    module,
    /export const MARK_DARK_SVG = "<svg .*viewBox=\\"5 16\.5 54 30\\" aria-hidden=\\"true\\" focusable=\\"false\\">/,
  );
  assert.match(module, /skillplane-mark-gradient-light/);
  assert.doesNotMatch(module, /<title>|role=|width=/);
  assert.match(module, /export const THEME_COLOR = "#0b0810";/);
});

test("cuts a download off once it passes the expected size", async () => {
  const body = Buffer.alloc(4096, 1);
  const server = createServer((request, response) => {
    // No content-length: the body is streamed in chunks, so only the running total can stop it.
    response.writeHead(200, { "content-type": "application/octet-stream" });
    response.write(body.subarray(0, 2048));
    response.end(body.subarray(2048));
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const cache = scratch();
  try {
    const { port } = server.address();
    await assert.rejects(
      fetchVerified("tokens.css", sha256(body), {
        sources: [`http://127.0.0.1:${port}/`],
        cacheDir: cache.dir,
        maxBytes: 1000,
      }),
      /more than the expected 1000 bytes/,
    );
  } finally {
    server.close();
    cache.done();
  }
});

test("judges a compressed response by its decoded size", async () => {
  // Random bytes don't compress: gzip makes them larger than the file the listing pins.
  const body = randomBytes(436);
  const encoded = gzipSync(body);
  assert.ok(encoded.length > body.length);
  const server = createServer((request, response) => {
    response.writeHead(200, {
      "content-encoding": "gzip",
      "content-length": String(encoded.length),
    });
    response.end(encoded);
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const cache = scratch();
  try {
    const { port } = server.address();
    const data = await fetchVerified("favicon.svg", sha256(body), {
      sources: [`http://127.0.0.1:${port}/`],
      cacheDir: cache.dir,
      maxBytes: body.length,
    });
    assert.equal(data.length, body.length);
  } finally {
    server.close();
    cache.done();
  }
});

test("treats an oversized or unreadable cache entry as a miss and repairs it", async () => {
  const good = scratch();
  const cache = scratch();
  try {
    const body = Buffer.from(":root {}\n");
    const expected = sha256(body);
    writeFileSync(join(good.dir, "tokens.css"), body);
    // A cache entry far bigger than the pinned file: never read in full, never trusted.
    writeFileSync(join(cache.dir, `${expected}-tokens.css`), Buffer.alloc(64 * 1024));
    const data = await fetchVerified("tokens.css", expected, {
      sources: [good.dir],
      cacheDir: cache.dir,
      maxBytes: body.length,
    });
    assert.equal(data.toString("utf8"), body.toString("utf8"));
    assert.equal(
      readFileSync(join(cache.dir, `${expected}-tokens.css`)).length,
      body.length,
    );
  } finally {
    good.done();
    cache.done();
  }
});

test("still returns verified bytes when the cache can't be written", async () => {
  const good = scratch();
  const cache = scratch();
  try {
    const body = Buffer.from(":root {}\n");
    const expected = sha256(body);
    writeFileSync(join(good.dir, "tokens.css"), body);
    // A folder where the cache entry would go: the rename fails, the download still counts.
    mkdirSync(join(cache.dir, `${expected}-tokens.css`));
    const data = await fetchVerified("tokens.css", expected, {
      sources: [good.dir],
      cacheDir: cache.dir,
    });
    assert.equal(data.toString("utf8"), body.toString("utf8"));
  } finally {
    good.done();
    cache.done();
  }
});

test("reads a relative source folder from the repository root, from any working directory", () => {
  const good = scratch();
  const cache = scratch();
  try {
    const body = Buffer.from(":root {}\n");
    writeFileSync(join(good.dir, "tokens.css"), body);
    const root = fileURLToPath(new URL("..", import.meta.url));
    // A child process started in a package folder, as Turbo runs each package's script.
    const code = `
      const { fetchVerified } = await import(${JSON.stringify(new URL("./brand.mjs", import.meta.url).href)});
      const data = await fetchVerified("tokens.css", ${JSON.stringify(sha256(body))}, {
        sources: [${JSON.stringify(relative(root, good.dir))}],
        cacheDir: ${JSON.stringify(cache.dir)},
      });
      process.stdout.write(data.toString("utf8"));
    `;
    const output = execFileSync(process.execPath, ["--input-type=module", "-e", code], {
      cwd: join(root, "packages", "ui"),
      encoding: "utf8",
    });
    assert.equal(output, body.toString("utf8"));
  } finally {
    good.done();
    cache.done();
  }
});
