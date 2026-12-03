import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const run = promisify(execFile);
const docs = fileURLToPath(new URL("../", import.meta.url));
const profileFixture = `data:text/javascript,${encodeURIComponent(`
  globalThis.fetch = async (input) => {
    const request = new URL(input);
    if (request.origin !== "https://publish.x.com")
      throw new Error("Unexpected network request: " + request.origin);
    return Response.json({ url: request.searchParams.get("url") });
  };
`)}`;

test("checks encoded public links, HTML redirects, anchors, and live README targets", async (t) => {
  const scratch = await mkdtemp(join(tmpdir(), "skillplane-links-test-"));
  t.after(() => rm(scratch, { recursive: true, force: true }));
  const assets = await mkdtemp(join(docs, "public", "test-docs-links-"));
  t.after(() => rm(assets, { recursive: true, force: true }));
  await mkdir(join(assets, "files"));
  await Promise.all([
    writeFile(
      join(assets, "guide.html"),
      '<h2 id="overview">Test guide</h2><h2 id="literal%20id">Test fragment</h2>',
    ),
    writeFile(join(assets, "conflict.html"), '<h2 id="intro">Test conflict</h2>'),
    writeFile(join(assets, "conflict"), "This exact file blocks the HTML redirect."),
    writeFile(
      join(assets, "files", "index.html"),
      '<a id="current" name="legacy"></a>',
    ),
    writeFile(join(assets, "files", "test-download.pdf"), "%PDF-1.4\n"),
  ]);
  const site = `https://skillplane.dev/docs/${basename(assets)}`;
  const input = join(scratch, "readme-links.txt");
  const output = join(scratch, "web-links.html");
  const check = () =>
    run(
      process.execPath,
      [
        "--experimental-strip-types",
        "--import",
        profileFixture,
        "scripts/check-links.mjs",
        output,
        input,
      ],
      { cwd: docs, timeout: 20_000 },
    );

  const working = [
    `${site}/guide#overview`,
    `${site}/guide/index.html#overview`,
    `${site}/guide/index/#overview`,
    `${site}/guide/index//#overview`,
    `${site}/guide.html#literal%20id`,
    `${site}/files/#legacy`,
    `${site}/files%2Ftest-download.pdf`,
  ];
  await writeFile(input, working.join("\n"));
  await check();
  const report = await readFile(output, "utf8");
  for (const href of working) assert.ok(report.includes(href), href);

  const broken = [
    `${site}/guide%2Ehtml#missing`,
    `${site}/guide/index%2F#overview`,
    `${site}/conflict/index#intro`,
  ];
  await writeFile(input, broken.join("\n"));
  await assert.rejects(check(), (error) => {
    for (const href of broken)
      assert.ok(
        error.stderr.includes(`packages/local-runtime/README.md: ${href}`),
        href,
      );
    return true;
  });
});
