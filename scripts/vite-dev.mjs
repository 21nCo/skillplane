#!/usr/bin/env node

import { fork } from "node:child_process";
import { realpathSync } from "node:fs";
import { createRequire } from "node:module";
import { constants } from "node:os";
import { dirname, resolve } from "node:path";
import { viteNodeOptions } from "./lib/vite-node-options.mjs";

function startVite() {
  const requireFromWorkspace = createRequire(resolve("package.json"));
  const vite = resolve(
    dirname(requireFromWorkspace.resolve("vite/package.json")),
    "bin/vite.js",
  );
  const child = fork(vite, process.argv.slice(2), {
    env: { ...process.env, NODE_OPTIONS: viteNodeOptions(process.env.NODE_OPTIONS) },
    execArgv: ["--import", import.meta.url],
    // A signal to the launcher's process group reaches Vite only through this relay.
    detached: process.platform !== "win32",
    stdio: ["inherit", "inherit", "inherit", "ipc"],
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
}

if (process.argv[1] && realpathSync(process.argv[1]) === import.meta.filename) {
  startVite();
} else if (process.send) {
  // Playwright can kill the launcher with SIGKILL. Vite still needs to shut down.
  if (!process.connected) process.exit(128 + constants.signals.SIGTERM);
  process.once("disconnect", () => process.kill(process.pid, "SIGTERM"));
  process.channel.unref();
}
