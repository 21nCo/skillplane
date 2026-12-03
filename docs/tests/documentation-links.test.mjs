import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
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

test("checks documentation pages and headings and submits README links for live validation", async (t) => {
  const scratch = await mkdtemp(join(tmpdir(), "skillplane-links-test-"));
  t.after(() => rm(scratch, { recursive: true, force: true }));
  const site = "https://skillplane.dev/docs";
  const page = `${site}/reference/workspace-repository`;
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

  const working = [site, `${page}#layout`, `${page}#%6cayout`];
  await writeFile(input, working.join("\n"));
  await check();
  const report = await readFile(output, "utf8");
  for (const href of working) assert.ok(report.includes(href), href);

  const broken = [
    `${page}#missing-test-heading`,
    `${site}/test-missing-page`,
    `${site}/guides/migrate-v1.2#steps`,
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
