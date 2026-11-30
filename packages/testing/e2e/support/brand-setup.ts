import { execFileSync } from "node:child_process";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

/**
 * Writes the pinned Skillplane brand files (packages/ui/src/brand/, the app's icons) before any browser test:
 * the harness starts the app with Vite directly, so no package script has run scripts/brand.mjs.
 */
export default function brandSetup(): void {
  const root = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..", "..", "..");
  execFileSync(process.execPath, [resolve(root, "scripts/brand.mjs")], {
    cwd: root,
    stdio: "inherit",
  });
}
