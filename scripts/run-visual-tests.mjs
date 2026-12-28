#!/usr/bin/env node

import { spawnSync } from "node:child_process";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { viteNodeOptions } from "./lib/vite-node-options.mjs";

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const args = process.argv.slice(2);
const filters = args.flatMap((argument, index) =>
  argument === "--filter" && args[index + 1] ? [args[index + 1]] : [],
);

const visualSelectors = new Map([
  ["skill-pages", ["skill-pages.visual.spec.ts"]],
  ["amendment-review", ["--grep", "@amendment-review"]],
  ["analytics-audit", ["analytics-audit.visual.spec.ts"]],
]);
const selector = filters.length === 1 ? visualSelectors.get(filters[0]) : undefined;
if (selector) {
  const result = spawnSync(
    "pnpm",
    [
      "exec",
      "playwright",
      "test",
      "--config",
      "packages/testing/playwright.config.ts",
      ...selector,
    ],
    {
      cwd: repoRoot,
      encoding: "utf8",
      stdio: "inherit",
      env: {
        ...process.env,
        NODE_OPTIONS: viteNodeOptions(
          [process.env.NODE_OPTIONS, "--conditions=development"]
            .filter(Boolean)
            .join(" "),
        ),
      },
    },
  );
  process.exit(result.status ?? 1);
}

const result = spawnSync("pnpm", ["exec", "turbo", "run", "test:visual", ...args], {
  cwd: repoRoot,
  encoding: "utf8",
  stdio: "inherit",
});
process.exit(result.status ?? 1);
