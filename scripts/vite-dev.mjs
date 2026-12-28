#!/usr/bin/env node

import { fork, spawnSync } from "node:child_process";
import { realpathSync } from "node:fs";
import { createRequire } from "node:module";
import { constants } from "node:os";
import { dirname, resolve } from "node:path";
import { isatty } from "node:tty";
import { pathToFileURL } from "node:url";
import { isMainThread } from "node:worker_threads";
import { viteNodeOptions } from "./lib/vite-node-options.mjs";

function relayTerminalInput(child) {
  const input = process.stdin;
  let check;
  const pause = () => {
    clearTimeout(check);
    input.unpipe(child.stdin);
    input.pause();
  };
  const followForegroundJob = () => {
    pause();
    if (child.stdin.destroyed || input.destroyed) return;
    const status = spawnSync(
      "ps",
      ["-o", "pgid=,tpgid=", "-p", String(process.pid)],
      { encoding: "utf8", timeout: 1_000 },
    );
    if (status.status !== 0) return;
    const [group, foreground] = status.stdout.trim().split(/\s+/).map(Number);
    if (group === foreground && group > 0) {
      // Only the launcher is in the shell's job group, so it owns terminal reads.
      input.pipe(child.stdin);
    } else if (foreground > 0) {
      // Shells can foreground an already running job without sending SIGCONT.
      check = setTimeout(followForegroundJob, 500).unref();
    }
  };

  child.stdin.on("error", pause);
  child.once("close", pause);
  followForegroundJob();
  return { pause, followForegroundJob };
}

function startVite(vite) {
  const hasProcessGroup = process.platform !== "win32";
  const hasTerminal = hasProcessGroup && isatty(0);
  const interactive = hasTerminal && !process.env.CI;
  const preload = new URL(import.meta.url);
  if (interactive) preload.searchParams.set("terminal", "1");
  const child = fork(vite, process.argv.slice(2), {
    env: { ...process.env, NODE_OPTIONS: viteNodeOptions(process.env.NODE_OPTIONS) },
    execArgv: ["--import", preload.href],
    // A signal to the launcher's process group reaches Vite only through this relay.
    detached: hasProcessGroup,
    stdio: [
      interactive ? "pipe" : hasTerminal ? "ignore" : "inherit",
      "inherit",
      "inherit",
      "ipc",
    ],
  });
  const terminal = interactive && child.stdin ? relayTerminalInput(child) : undefined;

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
    process.on("SIGHUP", () => {
      terminal?.pause();
      signalGroup("SIGHUP");
    });
    process.on("SIGTSTP", () => {
      terminal?.pause();
      // An orphaned process group ignores terminal stop signals with default handlers.
      signalGroup("SIGSTOP");
      process.kill(process.pid, "SIGSTOP");
    });
    process.on("SIGCONT", () => {
      signalGroup("SIGCONT");
      terminal?.followForegroundJob();
    });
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
  // Vite uses this property to enable its line-based CLI shortcuts on the relay.
  if (new URL(import.meta.url).searchParams.has("terminal")) {
    process.stdin.isTTY = true;
  }
  // Shut Vite down if a supervisor kills the launcher before it can relay a signal.
  if (!process.connected) process.exit(128 + constants.signals.SIGTERM);
  process.once("disconnect", () => process.kill(process.pid, "SIGTERM"));
  process.channel.unref();
}
