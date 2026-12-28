#!/usr/bin/env node

import { fork, spawn, spawnSync } from "node:child_process";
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
      "/bin/ps",
      ["-o", "pgid=,tpgid=", "-p", String(process.pid)],
      {
        encoding: "utf8",
        timeout: 1_000,
      },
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

function forkVite(vite, args, nodeOptions, interactive) {
  const preload = new URL(import.meta.url);
  if (interactive) preload.searchParams.set("terminal", "1");
  return fork(vite, args, {
    env: { ...process.env, NODE_OPTIONS: nodeOptions },
    execArgv: ["--import", preload.href],
    detached: process.platform !== "win32",
    stdio: ["inherit", "inherit", "inherit", "ipc"],
  });
}

function sendIfConnected(peer, message) {
  if (peer.connected) {
    peer.send(message, () => {
      // The peer can exit before the message is written.
    });
  }
}

function guardSuspendedVite(pid) {
  // A stopped Vite cannot react to losing its supervisor. This shell sees its input
  // close and resumes the group, so Vite's disconnect handler can shut it down.
  const guard = spawn("/bin/sh", ["-c", `read -r _; kill -CONT -${pid}`], {
    detached: true,
    stdio: ["pipe", "ignore", "ignore"],
  });
  guard.on("error", (error) => console.error(error.message));
  // Never kill a guard that did not start: Node would signal this process's own group.
  return guard.pid === undefined ? undefined : guard;
}

function superviseVite({ vite, args, nodeOptions, interactive }) {
  // This process stays runnable while the shell's job and Vite are both stopped.
  const child = forkVite(vite, args, nodeOptions, interactive);
  const signalGroup = (signal) => {
    if (child.pid === undefined || child.exitCode !== null || child.signalCode) {
      return false;
    }
    try {
      process.kill(-child.pid, signal);
      return true;
    } catch (error) {
      // macOS reports EPERM for a group whose exited leader is not reaped yet.
      if (error.code !== "ESRCH" && error.code !== "EPERM") throw error;
      return false;
    }
  };
  let suspended = false;
  let stopping = false;
  let guard;
  const releaseGuard = () => {
    guard?.kill("SIGKILL");
    guard = undefined;
  };
  const suspend = () => {
    if (child.pid === undefined) return;
    guard ??= guardSuspendedVite(child.pid);
    // Without the guard, a stopped Vite could outlive this process.
    suspended = guard !== undefined && signalGroup("SIGSTOP");
    if (suspended) sendIfConnected(process, "stopped");
    else releaseGuard();
  };
  const stop = (signal) => {
    if (!stopping) {
      stopping = true;
      signalGroup(signal);
    }
    if (suspended) {
      suspended = false;
      signalGroup("SIGCONT");
      releaseGuard();
    }
  };
  const launcherExited = () => stop("SIGTERM");
  process.once("disconnect", launcherExited);
  if (!process.connected) launcherExited();
  process.on("message", (signal) => {
    if (signal === "SIGSTOP" || signal === "SIGCONT") {
      if (stopping) return;
      if (signal === "SIGSTOP") {
        suspend();
        return;
      }
      suspended = false;
      signalGroup(signal);
      releaseGuard();
    } else {
      stop(signal);
    }
  });
  inheritExitStatus(child);
  child.once("exit", releaseGuard);
  child.once("close", () => {
    if (process.connected) process.disconnect();
  });
}

function startVite(vite) {
  const args = process.argv.slice(2);
  const nodeOptions = viteNodeOptions(process.env.NODE_OPTIONS);
  if (process.platform === "win32") {
    const child = forkVite(vite, args, nodeOptions, false);
    process.on("SIGINT", () => {
      // The shared console already delivers Ctrl+C to Vite.
    });
    for (const signal of ["SIGTERM", "SIGHUP"]) {
      process.on(signal, () => child.kill(signal));
    }
    inheritExitStatus(child);
    return;
  }

  const hasTerminal = isatty(0);
  const interactive = hasTerminal && !process.env.CI;
  let stdin = "inherit";
  if (interactive) stdin = "pipe";
  else if (hasTerminal) stdin = "ignore";
  let supervisor;
  let terminal;
  let suspending = false;
  // Register these first: a signal during startup then waits for the setup below
  // instead of stopping only the launcher.
  for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"]) {
    process.on(signal, () => {
      suspending = false;
      terminal?.pause();
      sendIfConnected(supervisor, signal);
    });
  }
  process.on("SIGTSTP", () => {
    terminal?.pause();
    suspending = true;
    // An orphaned process group ignores terminal stop signals with default handlers.
    sendIfConnected(supervisor, "SIGSTOP");
  });
  process.on("SIGCONT", () => {
    suspending = false;
    sendIfConnected(supervisor, "SIGCONT");
    terminal?.followForegroundJob();
  });
  supervisor = fork(import.meta.filename, ["--supervise-vite"], {
    // The launcher and Vite handle user options. The supervisor only forwards signals.
    env: { ...process.env, NODE_OPTIONS: "" },
    execArgv: [],
    detached: true,
    stdio: [stdin, "inherit", "inherit", "ipc"],
  });
  inheritExitStatus(supervisor);
  sendIfConnected(supervisor, { vite, args, nodeOptions, interactive });
  supervisor.on("message", (message) => {
    if (message === "stopped" && suspending) process.kill(process.pid, "SIGSTOP");
  });
  if (interactive && supervisor.stdin) terminal = relayTerminalInput(supervisor);
}

function inheritExitStatus(child) {
  child.on("error", (error) => {
    console.error(error.message);
    process.exitCode = 1;
  });
  child.on("exit", (code, signal) => {
    process.exitCode = code ?? 128 + constants.signals[signal];
  });
}

const isEntry =
  isMainThread &&
  process.argv[1] &&
  realpathSync(process.argv[1]) === import.meta.filename;

if (isEntry && process.argv[2] === "--supervise-vite" && process.send) {
  process.once("message", superviseVite);
} else if (isEntry) {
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
  // Shut Vite down if its parent disappears before it can relay a signal.
  if (!process.connected) process.exit(128 + constants.signals.SIGTERM);
  process.once("disconnect", () => process.kill(process.pid, "SIGTERM"));
  process.channel.unref();
}
