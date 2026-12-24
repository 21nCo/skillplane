import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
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

test("the UI kit exports the generated component where the icon check looks for it", () => {
  const { exports } = JSON.parse(
    readFileSync(join(root, "packages/ui/package.json"), "utf8"),
  );
  assert.equal(target.importPath, "@skillplane/ui/icons");
  for (const [subpath, file] of [
    ["./icons", "index.ts"],
    ["./icons/Icon.svelte", "Icon.svelte"],
  ])
    assert.equal(join("packages/ui", exports[subpath]), join(target.outDir, file));
});

// Vite copies the public folder into the build and serves it in development.
for (const workspace of ["app", "packages/ui"]) {
  test(`the ${workspace} build serves the sprite at the configured URL`, () => {
    const copy = join(root, workspace, "static", config.spriteUrl);
    rmSync(copy, { force: true });
    const publicDir = run(
      [
        "--input-type=module",
        "--eval",
        'import { resolveConfig } from "vite"; console.log("\\n" + (await resolveConfig({}, "build")).publicDir);',
      ],
      join(root, workspace),
    )
      .trim()
      .split("\n")
      .at(-1);
    assert.equal(join(publicDir, config.spriteUrl), copy);
    assert.deepEqual(
      readFileSync(copy),
      readFileSync(join(root, target.outDir, "sprite.svg")),
    );
  });
}
