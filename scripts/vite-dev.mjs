#!/usr/bin/env node

import { fork } from "node:child_process";
import { realpathSync } from "node:fs";
import { createRequire } from "node:module";
import { constants } from "node:os";
import { dirname, resolve } from "node:path";
import { isatty } from "node:tty";
import { pathToFileURL } from "node:url";
import { isMainThread } from "node:worker_threads";
import { viteNodeOptions } from "./lib/vite-node-options.mjs";

function startVite(vite) {
  const hasProcessGroup = process.platform !== "win32";
  // A detached session can read the terminal even while its launcher is a background job.
  const stdin = hasProcessGroup && isatty(0) ? "ignore" : "inherit";
  const child = fork(vite, process.argv.slice(2), {
    env: { ...process.env, NODE_OPTIONS: viteNodeOptions(process.env.NODE_OPTIONS) },
    execArgv: ["--import", import.meta.url],
    // A signal to the launcher's process group reaches Vite only through this relay.
    detached: hasProcessGroup,
    stdio: [stdin, "inherit", "inherit", "ipc"],
  });

  for (const signal of ["SIGINT", "SIGTERM"]) {
    process.on(signal, () => child.kill(signal));
  }

  if (hasProcessGroup) {
    const signalGroup = (signal) => {
      if (child.pid === undefined || child.exitCode !== null || child.signalCode)
        return;
      try {
        process.kill(-child.pid, signal);
      } catch (error) {
        if (error.code !== "ESRCH") throw error;
      }
    };
    process.on("SIGHUP", () => signalGroup("SIGHUP"));
    process.on("SIGTSTP", () => {
      // An orphaned process group ignores terminal stop signals with default handlers.
      signalGroup("SIGSTOP");
      process.kill(process.pid, "SIGSTOP");
    });
    process.on("SIGCONT", () => signalGroup("SIGCONT"));
  } else {
    process.on("SIGHUP", () => child.kill("SIGHUP"));
  }

  child.on("error", (error) => {
    console.error(error.message);
    process.exitCode = 1;
  });
  child.on("exit", (code, signal) => {
    process.exitCode = code ?? 128 + constants.signals[signal];
  });
}

if (
  isMainThread &&
  process.argv[1] &&
  realpathSync(process.argv[1]) === import.meta.filename
) {
  const requireFromWorkspace = createRequire(resolve("package.json"));
  const vite = resolve(
    dirname(requireFromWorkspace.resolve("vite/package.json")),
    "bin/vite.js",
  );
  if (process.argv[2] === "--in-process") {
    // Playwright sets NODE_OPTIONS before launch and owns this process group.
    process.argv.splice(1, 2, vite);
    await import(pathToFileURL(vite).href);
  } else {
    startVite(vite);
  }
} else if (isMainThread && process.send) {
  // Shut Vite down if a supervisor kills the launcher before it can relay a signal.
  if (!process.connected) process.exit(128 + constants.signals.SIGTERM);
  process.once("disconnect", () => process.kill(process.pid, "SIGTERM"));
  process.channel.unref();
}
