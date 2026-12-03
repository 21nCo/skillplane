import { build } from "esbuild";
import { chmodSync, readFileSync } from "node:fs";

const { version } = JSON.parse(
  readFileSync(new URL("package.json", import.meta.url), "utf8"),
);

await build({
  entryPoints: ["src/cli.ts"],
  outfile: "dist/skillplane.mjs",
  bundle: true,
  platform: "node",
  format: "esm",
  target: "node22",
  conditions: ["development"],
  define: { SKILLPLANE_CLI_VERSION: JSON.stringify(version) },
  banner: {
    js: "import { createRequire as skillplaneCreateRequire } from 'node:module'; const require = skillplaneCreateRequire(import.meta.url);",
  },
});
chmodSync("dist/skillplane.mjs", 0o755);
