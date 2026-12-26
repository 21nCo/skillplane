import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("..", import.meta.url));
const config = JSON.parse(readFileSync(join(root, "iconfn.config.json"), "utf8"));
const [target] = config.targets;

function run(args, cwd = root) {
  const result = spawnSync(process.execPath, args, { cwd, encoding: "utf8" });
  assert.equal(result.status, 0, `${args[0]}\n${result.stdout}${result.stderr}`);
  return result.stdout;
}
const iconfn = (...args) => run(["node_modules/@iconfn/cli/dist/cli.js", ...args]);

test("the lock and the generated icons match the config and the installed set", () => {
  for (const file of [
    "iconfn.lock.json",
    ...["sprite.svg", "index.ts", "Icon.svelte"].map((name) =>
      join(target.outDir, name),
    ),
  ])
    assert.ok(existsSync(join(root, file)), `${file} is missing`);
  iconfn("generate", "--check");
});

test("every icon named in the app and the UI kit is in the config", () => {
  iconfn("check");
});

// Builds a one-page site in a scratch folder with each workspace's own build config. The checkout's files and build
// output stay untouched, so builds can run next to this test.
// Folder links in it are junctions, which Windows creates without extra privileges; other systems ignore the type.
function scratch(t) {
  const folder = realpathSync(mkdtempSync(join(tmpdir(), "skillplane-icons-test-")));
  t.after(() => rmSync(folder, { recursive: true, force: true }));
  return folder;
}
const vite = join(root, "packages/ui/node_modules/vite/bin/vite.js");

const mitLicence = `MIT License

Copyright (c) <year> Phosphor Icons

Permission is hereby granted, free of charge, to any person obtaining a copy of this software and associated
documentation files (the "Software"), to deal in the Software without restriction, including without limitation the
rights to use, copy, modify, merge, publish, distribute, sublicense, and/or sell copies of the Software, and to permit
persons to whom the Software is furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all copies or substantial portions of the
Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR IMPLIED, INCLUDING BUT NOT LIMITED TO THE
WARRANTIES OF MERCHANTABILITY, FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE AUTHORS OR
COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR
OTHERWISE, ARISING FROM, OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.`.replace(/\s+/g, " ");

function assertPublished(output) {
  assert.deepEqual(
    readFileSync(join(output, config.spriteUrl)),
    readFileSync(join(root, target.outDir, "sprite.svg")),
  );
  const licence = readFileSync(
    join(output, dirname(config.spriteUrl), "LICENSE.txt"),
    "utf8",
  );
  assert.equal(
    licence,
    readFileSync(join(root, "packages/ui/phosphor-license.txt"), "utf8"),
  );
  // The copies could lose the same words, so the text is also compared with the whole MIT licence, in any line
  // wrapping and with any copyright year.
  assert.equal(
    licence
      .replace(/\s+/g, " ")
      .trim()
      .replace(/\(c\) \d{4} /, "(c) <year> "),
    mitLicence,
  );
}

const workbench = [
  "--config",
  join(root, "packages/ui/vite.config.ts"),
  "--outDir",
  "dist",
];

test("the workbench build publishes the sprite and its licence", (t) => {
  const folder = scratch(t);
  writeFileSync(join(folder, "index.html"), "<!doctype html><title>Icons</title>");
  run([vite, "build", folder, ...workbench], folder);
  assertPublished(join(folder, "dist"));
});

test("@skillplane/ui/icons exports the component, which renders from the sprite", (t) => {
  const folder = scratch(t);
  symlinkSync(join(root, "app/node_modules"), join(folder, "node_modules"), "junction");
  writeFileSync(join(folder, "package.json"), '{ "type": "module" }');
  writeFileSync(
    join(folder, "entry.js"),
    `import { render } from "svelte/server";
import { Icon } from "@skillplane/ui/icons";
import DirectIcon from "@skillplane/ui/icons/Icon.svelte";
console.log(render(Icon, { props: { name: "ph-archive" } }).body);
console.log(render(DirectIcon, { props: { name: "ph-gear" } }).body);
`,
  );
  run([vite, "build", folder, "--ssr", "entry.js", ...workbench], folder);
  const html = run(["dist/entry.js"], folder);
  for (const name of ["ph-archive", "ph-gear"])
    assert.ok(html.includes(`href="${config.spriteUrl}#${name}"`), `${name}\n${html}`);
});

test("the app build publishes the sprite and its licence", (t) => {
  const folder = scratch(t);
  const app = join(folder, "app");
  mkdirSync(join(app, "src/routes"), { recursive: true });
  for (const path of ["packages", "deployment", "app/node_modules"])
    symlinkSync(join(root, path), join(folder, path), "junction");
  for (const file of [
    "package.json",
    "svelte.config.js",
    "vite.config.ts",
    "wrangler.jsonc",
  ])
    copyFileSync(join(root, "app", file), join(app, file));
  writeFileSync(join(app, "src/app.html"), "%sveltekit.head%%sveltekit.body%");
  writeFileSync(join(app, "src/routes/+page.svelte"), "<p>Icons</p>");
  run([vite, "build"], app);
  assertPublished(join(app, ".svelte-kit/cloudflare"));
});
