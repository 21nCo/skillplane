import { spawnSync } from "node:child_process";
import { existsSync, lstatSync, realpathSync, unlinkSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { RuntimeError, requireValue } from "./contracts.js";
import { hash, readSafe, safeDirectory, writeAtomic } from "./files.js";
import type { Runtime } from "./runtime.js";

const interval = 1800;
export const syncUsage =
  "Use skillplane sync alone, or add one of these words: enable, status, disable.";
interface Job {
  plist: string;
  config: string;
}
interface Run {
  time: string;
  result: string;
  projections?: number;
}
type Controller = (
  action: "print" | "bootstrap" | "bootout",
  target: string,
  file?: string,
) => boolean;

function xml(s: string): string {
  if (Array.from(s).some((char) => char.charCodeAt(0) < 32))
    throw new RuntimeError("BACKGROUND_PATH_INVALID");
  return s.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
}

/** Fixed executable and arguments. Neither a shell nor a credential enters the plist. */
function manifest(label: string, args: string[]): string {
  return `<?xml version="1.0" encoding="UTF-8"?>
<plist version="1.0"><dict>
<key>Label</key><string>${label}</string>
<key>ProgramArguments</key><array>
${args.map((s) => "<string>" + xml(s) + "</string>").join("\n")}
</array>
<key>StartInterval</key><integer>${String(interval)}</integer>
<key>RunAtLoad</key><true/>
<key>ProcessType</key><string>Background</string>
</dict></plist>
`;
}

const launchctl: Controller = (action, target, file) => {
  const child = spawnSync("/bin/launchctl", [action, target, ...(file ? [file] : [])], {
    stdio: "ignore",
    timeout: 15000,
  });
  if (child.status === 0) return true;
  if (action === "print" && child.status === 113) return false;
  const messages = {
    print: "launchctl print failed",
    bootstrap:
      "macOS did not start the background sync, so it is not running. Run skillplane sync enable again.",
    bootout:
      "macOS did not stop the background sync, so it is still on. Run skillplane sync disable again.",
  };
  throw new RuntimeError("LAUNCHCTL_FAILED", messages[action]);
};

export function macAgent() {
  if (process.platform !== "darwin" || !process.getuid || process.getuid() === 0)
    throw new RuntimeError("BACKGROUND_REQUIRES_MACOS_USER");
  return {
    domain: "gui/" + String(process.getuid()),
    directory: join(homedir(), "Library", "LaunchAgents"),
    cli: realpathSync(requireValue(process.argv[1])),
    control: launchctl,
  };
}

/** One login agent per runtime home and project, independently of the active shell. */
export async function backgroundSync(
  runtime: Runtime,
  project: string,
  action: string,
  agent = macAgent(),
) {
  const { store } = runtime;
  project = resolve(project);
  const label =
    "dev.skillplane.sync." + hash(JSON.stringify([store.root, project])).slice(0, 32);
  const service = agent.domain + "/" + label;
  const path = join(agent.directory, label + ".plist");
  const key = "background:" + label;
  const logKey = "runs:" + label;
  const history = () => store.get<Run[]>(logKey) ?? [];
  function log(run: Run) {
    store.transaction(() => store.set(logKey, [run, ...history()].slice(0, 20)));
    return run;
  }
  if (action === "scheduled") {
    const time = new Date().toISOString();
    try {
      const job = store.get<Job>(key);
      if (!job) throw new RuntimeError("BACKGROUND_DISABLED");
      const result = await runtime.syncTargets(project, job.config);
      return log({ time, result: "ok", projections: result.projections.length });
    } catch (error) {
      // Server messages and raw failures can contain content. Store codes only.
      const code =
        error instanceof RuntimeError && /^[A-Z_]{1,64}$/.test(error.code)
          ? error.code
          : "SYNC_FAILED";
      log({ time, result: code });
      throw new RuntimeError(code);
    }
  }
  if (!["enable", "status", "disable"].includes(action))
    throw new RuntimeError("ARGUMENT_INVALID", syncUsage);
  safeDirectory(dirname(path), action === "enable");
  const status = (enabled: boolean, installed: boolean) => ({
    label,
    enabled,
    installed,
    intervalSeconds: interval,
    runs: history(),
  });
  const inspect = () => {
    const job = store.get<Job>(key);
    let present = false;
    try {
      lstatSync(path);
      present = true;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
    }
    if (present && readSafe(path).toString() !== job?.plist)
      throw new RuntimeError(
        "BACKGROUND_AGENT_CHANGED",
        `The background agent's file was edited by hand. Delete ${path}, then run skillplane sync disable and skillplane sync enable.`,
      );
    const loaded = agent.control("print", service);
    if (loaded && !job && action !== "disable")
      throw new RuntimeError("BACKGROUND_AGENT_COLLISION");
    return { job, present, loaded };
  };
  // Record the exact agent before creating it, so an interrupted enable can be
  // finished by enable or undone by disable.
  const planned = store.transaction(() => {
    const { job, present, loaded } = inspect();
    if (action === "status") return status(loaded, present);
    if (action === "disable") {
      if (loaded) agent.control("bootout", service);
      if (present) unlinkSync(path);
      store.delete(key);
      return status(false, false);
    }
    if (!existsSync(join(project, "skillplane.json")))
      throw new RuntimeError(
        "REQUEST_FAILED",
        "This folder is not a Skillplane project. Go to your project folder, or run skillplane init here first.",
      );
    const context = runtime.project(project);
    if (!context.targets.length)
      throw new RuntimeError(
        "BACKGROUND_SKILLS_ONLY",
        "This project has no skill target. Add one to targets in skillplane.json, then run skillplane sync enable again.",
      );
    if (context.instructions?.length)
      throw new RuntimeError(
        "BACKGROUND_SKILLS_ONLY",
        "This project also manages instruction files, which background sync does not touch. Run skillplane sync yourself instead.",
      );
    const config = hash(JSON.stringify(context));
    const plist = manifest(label, [
      process.execPath,
      agent.cli,
      "--home",
      store.root,
      "--project",
      project,
      "sync",
      "scheduled",
    ]);
    if (job && (job.config !== config || job.plist !== plist))
      throw new RuntimeError(
        "BACKGROUND_RECONFIGURE",
        "The project settings or the Skillplane installation changed since background sync was switched on. Run skillplane sync disable, then skillplane sync enable.",
      );
    store.set(key, { config, plist });
    return { plist, fresh: !job };
  });
  if (!("plist" in planned)) return planned;
  const failure = store.transaction(() => {
    const { job, present, loaded } = inspect();
    if (job?.plist !== planned.plist)
      throw new RuntimeError("BACKGROUND_AGENT_CHANGED");
    try {
      if (!present) writeAtomic(path, planned.plist);
      if (!loaded) agent.control("bootstrap", agent.domain, path);
      return undefined;
    } catch (error) {
      if (planned.fresh) {
        try {
          // A timed-out bootstrap may still have registered the agent.
          if (agent.control("print", service)) agent.control("bootout", service);
          if (existsSync(path)) unlinkSync(path);
          store.delete(key);
        } catch {
          // The job stays recorded, so disable can finish the removal.
        }
      }
      return { error };
    }
  });
  if (failure) throw failure.error;
  return status(true, true);
}
