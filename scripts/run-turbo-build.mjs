#!/usr/bin/env node

import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const workspaceAliases = new Map([
  ["app", "@skillplane/app"],
  ["mcp", "@skillplane/mcp"],
]);
const input = process.argv.slice(2);
const argumentsForTurbo = [];

for (let index = 0; index < input.length; index += 1) {
  const argument = input[index];
  if (argument === "--filter") {
    const value = input[index + 1];
    if (!value) {
      process.stderr.write("--filter requires a workspace name\n");
      process.exit(2);
    }
    argumentsForTurbo.push("--filter", workspaceAliases.get(value) ?? value);
    index += 1;
  } else if (argument?.startsWith("--filter=")) {
    const value = argument.slice("--filter=".length);
    argumentsForTurbo.push(`--filter=${workspaceAliases.get(value) ?? value}`);
  } else if (argument) {
    argumentsForTurbo.push(argument);
  }
}

// The pinned brand files are git-ignored outputs no Turbo task restores: write them before every build, so a
// build replayed from cache still leaves the app's icons and the MCP Worker's assets in place for Wrangler. Every
// deploy path (pnpm deploy:*, and the deploy scripts run directly) builds through here.
const brand = spawnSync(
  process.execPath,
  [fileURLToPath(new URL("./brand.mjs", import.meta.url))],
  {
    stdio: "inherit",
  },
);
if (brand.status !== 0) process.exit(brand.status ?? 1);

const result = spawnSync(
  "pnpm",
  ["exec", "turbo", "run", "build", ...argumentsForTurbo],
  {
    stdio: "inherit",
  },
);
process.exit(result.status ?? 1);
