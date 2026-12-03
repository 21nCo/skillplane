import { build } from "esbuild";
import { chmodSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { bundledLicenseNotices } from "./bundle-licenses.mjs";

const packageRoot = fileURLToPath(new URL(".", import.meta.url));
const repoRoot = fileURLToPath(new URL("../..", import.meta.url));
const { version } = JSON.parse(
  readFileSync(new URL("package.json", import.meta.url), "utf8"),
);

const { metafile, outputFiles } = await build({
  absWorkingDir: packageRoot,
  entryPoints: ["src/cli.ts"],
  outfile: "dist/skillplane.mjs",
  bundle: true,
  metafile: true,
  write: false,
  platform: "node",
  format: "esm",
  target: "node22",
  conditions: ["development"],
  define: { SKILLPLANE_CLI_VERSION: JSON.stringify(version) },
  banner: {
    js: "import { createRequire as skillplaneCreateRequire } from 'node:module'; const require = skillplaneCreateRequire(import.meta.url);",
  },
});
const notices = bundledLicenseNotices(metafile, packageRoot, repoRoot);
mkdirSync(new URL("dist/", import.meta.url), { recursive: true });
for (const file of outputFiles) {
  writeFileSync(file.path, file.contents);
  chmodSync(file.path, 0o755);
}
writeFileSync(new URL("dist/THIRD-PARTY-NOTICES.txt", import.meta.url), notices);
