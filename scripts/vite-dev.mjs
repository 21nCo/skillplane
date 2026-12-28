#!/usr/bin/env node

import { spawn } from "node:child_process";
import { createRequire } from "node:module";
import { constants } from "node:os";
import { dirname, resolve } from "node:path";
import { viteNodeOptions } from "./lib/vite-node-options.mjs";

const requireFromWorkspace = createRequire(resolve("package.json"));
const vite = resolve(dirname(requireFromWorkspace.resolve("vite/package.json")), "bin/vite.js");
const child = spawn(process.execPath, [vite, ...process.argv.slice(2)], {
  env: { ...process.env, NODE_OPTIONS: viteNodeOptions(process.env.NODE_OPTIONS) },
  stdio: "inherit",
});

for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"]) {
  process.on(signal, () => child.kill(signal));
}

child.on("error", (error) => {
  console.error(error.message);
  process.exitCode = 1;
});
child.on("exit", (code, signal) => {
  process.exitCode = code ?? 128 + constants.signals[signal];
});
