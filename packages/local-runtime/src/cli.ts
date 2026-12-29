#!/usr/bin/env node
import { login, logout } from "./oauth.js";
import { backgroundSync, syncUsage } from "./background.js";
import { requireValue } from "./contracts.js";
import type { UsageEvent } from "./analytics.js";
import { lstatSync, readFileSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { resolve, join } from "node:path";
import { pathToFileURL } from "node:url";
import {
  Runtime,
  LocalStore,
  Profiles,
  CloudWorkspaceProvider,
  RuntimeError,
  targetSchema,
  projectSchema,
  workspaceKey,
  instructionTargetId,
  snapshotInstructions,
  type CreateRequest,
  type AmendRequest,
} from "./index.js";
import { readSafe } from "./files.js";
import { workspaceRepository, writeWorkspaceRepository } from "./git-export.js";
import { FetchFolderError, fetchSkillFolder } from "./fetch-folder.js";
import { AmendFolderError, amendSkillFolder } from "./amend-folder.js";
declare const SKILLPLANE_CLI_VERSION: string;

const helpHeader = `Skillplane local and cloud workspaces (Node >=22.13)
Global flags: --home DIR (private runtime state), --project DIR
  --help, -h                           Show help for the root command or a subcommand
  --                                   Treat remaining arguments as literal values`;
const rootVersionHelp = "  skillplane --version, skillplane -v   Print the CLI version";
const commandHelp = new Map([
  [
    "login",
    "  login [ALIAS] [--no-browser]         Sign in for read-only skill access or print a sign-in link",
  ],
  [
    "logout",
    "  logout [ALIAS]                       Revoke the OAuth session and clear its credential",
  ],
  [
    "init",
    "  init [NAME] [--target claude|codex]    Create an offline local workspace/project",
  ],
  [
    "configure",
    "  configure FILE                       Validate and save project context",
  ],
  [
    "profile add",
    "  profile add ALIAS ENDPOINT ACCOUNT   Read a credential from stdin into OS secret store",
  ],
  [
    "profile list",
    "  profile list                         List named account profiles (no credentials)",
  ],
  [
    "list",
    "  list [--primary]                     List catalog IDs, optionally only from the primary workspace",
  ],
  [
    "create",
    "  create FILE                          Create an initial published version in the primary workspace",
  ],
  [
    "amend",
    `  amend FILE                           Propose digest-checked exact-base amendment
  amend DIR --summary TEXT --why TEXT [--evidence TEXT] [--checked TEXT]
            [--step patch|minor|major] [--agent NAME] [--model NAME]
            [--dry-run] [--onto-latest]`,
  ],
  [
    "candidates",
    "  candidates SKILL_ID                  Inspect drafts/amendments in primary workspace",
  ],
  [
    "decide",
    "  decide FILE                          Approve/reject exact review; JSON parameters",
  ],
  [
    "retrieve",
    "  retrieve SKILL_ID [VERSION_ID] [--agent PRODUCT]    Read primary workspace version",
  ],
  [
    "fetch",
    `  fetch NAME DIR [--workspace WORKSPACE] [--version X] [--digest D]
                 [--path FILE | --manifest-only] [--timeout SECONDS]
                                       Fetch a checked published skill into a folder`,
  ],
  ["export", "  export SKILL_ID FILE [VERSION_ID]     Export an immutable bundle"],
  [
    "export --git",
    "  export --git DIR [--force]           Write current published skills as a repository tree",
  ],
  [
    "import",
    "  import FILE KEY                       Import a bundle as a new local/cloud skill",
  ],
  [
    "sync",
    `  sync                                 Atomically install/update configured projections
                                       and instruction files (never overwrites a file
                                       Skillplane did not write or that was hand-edited)`,
  ],
  [
    "sync enable",
    "  sync enable                          Enable macOS background skill sync every 30 minutes",
  ],
  [
    "sync status",
    "  sync status                          Show the login agent and its last 20 runs",
  ],
  [
    "sync disable",
    "  sync disable                         Stop background sync and keep installed skills",
  ],
  ["resolve", "  resolve PROJECTION_ID [--live-only|--cache-only] [--agent PRODUCT]"],
  [
    "approve-trust",
    "  approve-trust ID DIGEST               Approve exactly the reviewed pending digest",
  ],
  [
    "instructions list",
    "  instructions list                    List instructions IDs in the primary workspace",
  ],
  [
    "instructions adopt",
    `  instructions adopt PATH [--artifact SLUG]
                                       Back up an existing instructions file and import
                                       it as a draft; sync takes it over once published`,
  ],
  [
    "rollback",
    `  rollback ID                          Restore and pin the previous verified version
  rollback TARGET [--force]            Restore an instructions file's previous version`,
  ],
  [
    "uninstall",
    `  uninstall ID                         Remove only a verified owned projection link
  uninstall TARGET [--force]           Restore an adopted instructions file's original,
                                       else remove the managed file; --force backs up
                                       a hand-edited file first (TARGET: ID or path)`,
  ],
  [
    "doctor",
    `  doctor [--online]                     Check ownership, divergence, pending trust, freshness
                                       and instruction file state`,
  ],
  [
    "usage",
    "  usage                                Observed counts and coverage disclosure",
  ],
  [
    "usage-upload",
    "  usage-upload                         Upload queued primary cloud events after consent",
  ],
  [
    "usage-record",
    "  usage-record FILE                    Record a local action or completion report",
  ],
  [
    "usage-consent",
    "  usage-consent on|off                  Explicitly enable/disable local event upload",
  ],
]);
const helpFooter =
  "All writes route only to skillplane.json primary. Mounted sources are read-only.";
const booleanOptions = new Set([
  "--no-browser",
  "--live-only",
  "--cache-only",
  "--online",
  "--force",
  "--manifest-only",
]);
const amendTextOptions = new Set([
  "--summary",
  "--why",
  "--evidence",
  "--checked",
  "--step",
  "--model",
]);

function amendFolderArguments(args: string[]) {
  const values = new Map<string, string>();
  const missing = new Set<string>();
  const flags = new Set<string>();
  for (let index = 0; index < args.length; index++) {
    const option = requireValue(args[index]);
    if (option === "--dry-run" || option === "--onto-latest") flags.add(option);
    else if (amendTextOptions.has(option)) {
      const value = args[index + 1];
      if (!value || value.startsWith("--")) missing.add(option);
      else {
        values.set(option, value);
        index++;
      }
    } else {
      throw new AmendFolderError(
        "AMEND_ARGUMENT_INVALID",
        "See skillplane amend --help for folder options.",
      );
    }
  }
  if (missing.size > 0) {
    for (const option of ["--summary", "--why"])
      if (!values.has(option)) missing.add(option);
    throw new AmendFolderError(
      "AMEND_ARGUMENT_INVALID",
      `Supply values for ${[...missing].join(", ")}.`,
    );
  }
  return {
    summary: values.get("--summary"),
    why: values.get("--why"),
    evidence: values.get("--evidence"),
    checked: values.get("--checked"),
    step: values.get("--step"),
    model: values.get("--model"),
    dryRun: flags.has("--dry-run"),
    ontoLatest: flags.has("--onto-latest"),
  };
}

function isAmendDirectory(path: string | undefined): path is string {
  try {
    return path !== undefined && lstatSync(resolve(path)).isDirectory();
  } catch {
    return false;
  }
}

/**
 * Prints usage for all commands or for the requested command or subcommand.
 * An unknown subcommand falls back to its parent command's help. Returns
 * false when no help entry matches.
 */
function printHelp(path: readonly string[] = []): boolean {
  const [command, subcommand] = path;
  const nested =
    command && subcommand ? commandHelp.get(`${command} ${subcommand}`) : undefined;
  const details = nested
    ? [nested]
    : [...commandHelp]
        .filter(
          ([name]) => !command || name === command || name.startsWith(`${command} `),
        )
        .map(([, usage]) => usage);
  if (details.length === 0) return false;
  if (!command) details.unshift(rootVersionHelp);
  console.log([helpHeader, ...details, helpFooter].join("\n"));
  return true;
}

/**
 * Runs one command line and prints its result. Options are read only before a
 * `--` separator, and failures are thrown for the caller to report.
 */
export async function main(args = process.argv.slice(2)): Promise<void> {
  const separator = args.indexOf("--");
  const options = args.slice(0, separator === -1 ? args.length : separator);
  const literals = separator === -1 ? [] : args.slice(separator + 1);
  const gitExport = options.includes("--git");
  let missingOption: string | undefined;
  const value = (flag: string, fallback?: string): string | undefined => {
    const index = options.indexOf(flag);
    if (index < 0) return fallback;
    const found = options[index + 1];
    if (!found || found.startsWith("--")) {
      missingOption ??= flag;
      options.splice(index, 1);
      return fallback;
    }
    options.splice(index, 2);
    return found;
  };
  const homeOption = value("--home");
  const projectOption = value("--project");
  const agentOption = value("--agent", "unknown");
  const target = value("--target");
  const git = value("--git");
  const artifact = value("--artifact");
  const fetching = options[0] === "fetch";
  const fetchWorkspace = fetching ? value("--workspace") : undefined;
  const fetchVersion = fetching ? value("--version") : undefined;
  const fetchDigest = fetching ? value("--digest") : undefined;
  const fetchPath = fetching ? value("--path") : undefined;
  const fetchTimeout = fetching ? value("--timeout") : undefined;
  const flags = new Set(options.filter((arg) => booleanOptions.has(arg)));
  const operands = options.filter((arg) => !flags.has(arg));
  const helpIndex = operands.findIndex((arg) => arg === "--help" || arg === "-h");
  if (helpIndex !== -1) {
    const path = operands.slice(0, helpIndex);
    if (path[0] === "help" && printHelp()) return;
    if (path[0] === "export" && gitExport && printHelp(["export", "--git"])) return;
    if (printHelp(path)) return;
  }
  if (missingOption !== undefined)
    throw new RuntimeError("ARGUMENT_REQUIRED", missingOption);

  const [command, ...rest] = [...operands, ...literals];
  const optionCommand = operands[0];
  if (flags.has("--no-browser") && command !== "login")
    throw new RuntimeError("ARGUMENT_INVALID");
  if (flags.has("--manifest-only") && command !== "fetch")
    throw new RuntimeError("ARGUMENT_INVALID");
  if (!command || optionCommand === "help") {
    printHelp();
    return;
  }
  if (optionCommand === "--version" || optionCommand === "-v") {
    const version =
      typeof SKILLPLANE_CLI_VERSION === "undefined"
        ? (
            JSON.parse(
              readFileSync(new URL("../package.json", import.meta.url), "utf8"),
            ) as {
              version: string;
            }
          ).version
        : SKILLPLANE_CLI_VERSION;
    console.log(version);
    return;
  }
  const root = resolve(
    requireValue(
      homeOption ?? process.env.SKILLPLANE_HOME ?? join(homedir(), ".skillplane"),
    ),
  );
  const project = resolve(requireValue(projectOption ?? process.cwd()));
  const agent = requireValue(agentOption);
  if (git !== undefined && command !== "export")
    throw new RuntimeError("ARGUMENT_INVALID", "--git applies only to export");
  if (flags.has("--force") && !["export", "rollback", "uninstall"].includes(command))
    throw new RuntimeError(
      "ARGUMENT_INVALID",
      "--force applies only to export, rollback and uninstall",
    );
  if (artifact !== undefined && (command !== "instructions" || rest[0] !== "adopt"))
    throw new RuntimeError(
      "ARGUMENT_INVALID",
      "--artifact applies only to instructions adopt",
    );
  const required = (index: number): string => {
    const v = rest[index];
    if (!v) throw new RuntimeError("ARGUMENT_REQUIRED");
    return v;
  };
  const json = (path: string): unknown =>
    JSON.parse(readSafe(resolve(path), 10 * 1024 * 1024).toString());
  const store = new LocalStore(root);
  const runtime = new Runtime(store);
  let result: unknown;
  try {
    switch (command) {
      case "init":
        result = runtime.setup(
          project,
          rest[0] ?? "Personal",
          target ? [targetSchema.parse({ adapter: target })] : [],
        );
        break;
      case "configure":
        result = runtime.configure(project, json(required(0)));
        break;
      case "login":
        if (rest.length > 1) throw new RuntimeError("ARGUMENT_INVALID");
        result = await login(
          runtime.profiles,
          rest[0],
          flags.has("--no-browser")
            ? (url) => {
                console.error(
                  "Open on this computer within five minutes:\n" + url.href,
                );
                return Promise.resolve();
              }
            : undefined,
        );
        break;
      case "logout":
        if (rest.length > 1) throw new RuntimeError("ARGUMENT_INVALID");
        result = await logout(runtime.profiles, rest[0]);
        break;
      case "profile": {
        const profiles = new Profiles(store);
        if (rest[0] === "list") result = profiles.list();
        else if (rest[0] === "add") {
          if (process.stdin.isTTY)
            throw new RuntimeError(
              "CREDENTIAL_STDIN_REQUIRED",
              "Pipe the token from your credential manager; it is never a command argument",
            );
          let token = "";
          for await (const chunk of process.stdin) {
            token += String(chunk);
            if (token.length > 16384) throw new RuntimeError("CREDENTIAL_INVALID");
          }
          result = await profiles.add(
            required(1),
            required(2),
            required(3),
            token.trim(),
          );
        } else throw new RuntimeError("UNKNOWN_COMMAND");
        break;
      }
      case "list": {
        const context = runtime.project(project);
        if (optionCommand === "list" && operands.slice(1).includes("--primary")) {
          if (rest.length !== 1)
            throw new RuntimeError("ARGUMENT_INVALID", "Use list --primary");
          const provider = runtime.provider(context.primary);
          const workspace = workspaceKey(provider.workspace);
          result = (await provider.list("skill")).map(({ slug, id }) => ({
            name: slug,
            workspace,
            skillId: id,
          }));
          break;
        }
        result = (await runtime.catalog(context)).map((i) => ({
          name: i.name,
          workspace: workspaceKey(i.provider.workspace),
          skillId: i.skillId,
        }));
        break;
      }
      case "create":
        result = await runtime.create(
          runtime.project(project),
          json(required(0)) as CreateRequest,
        );
        break;
      case "amend": {
        const path = rest[0];
        if (operands[1]?.startsWith("--"))
          throw new RuntimeError("ARGUMENT_INVALID", "Put the amend path first.");
        if (isAmendDirectory(path)) {
          const folderOptions = operands.slice(2);
          if (rest.length - 1 !== folderOptions.length)
            throw new RuntimeError("ARGUMENT_INVALID", "amend DIR takes one operand.");
          const workspace = runtime.project(project).primary;
          await amendSkillFolder({
            ...amendFolderArguments(folderOptions),
            dir: path,
            workspace,
            connect: () => runtime.provider(workspace, agent),
            report: (message) => console.log(message),
          });
          return;
        }
        if (rest.length > 1)
          throw new RuntimeError(
            "ARGUMENT_INVALID",
            "amend FILE accepts one file and supports no folder options, including --dry-run.",
          );
        result = await runtime.amend(
          runtime.project(project),
          json(required(0)) as AmendRequest,
        );
        break;
      }
      case "candidates":
        result = await runtime
          .provider(runtime.project(project).primary)
          .candidates(required(0));
        break;
      case "decide": {
        const input = json(required(0)) as {
          skillId: string;
          reviewId: string;
          expectedUpdatedAt: string;
          approve: boolean;
          reason: string;
          idempotencyKey: string;
        };
        if (typeof input.approve !== "boolean")
          throw new RuntimeError("DECISION_INVALID");
        result = await runtime
          .provider(runtime.project(project).primary)
          .decide(
            input.skillId,
            input.reviewId,
            input.expectedUpdatedAt,
            input.approve,
            input.reason,
            input.idempotencyKey,
          );
        break;
      }
      case "retrieve": {
        const skillId = required(0);
        const snapshot = await runtime
          .provider(runtime.project(project).primary)
          .retrieve(skillId, rest[1])
          .catch((error: unknown) => {
            if (
              error instanceof RuntimeError &&
              (error.code === "SKILL_NOT_FOUND" ||
                error.code === "CLOUD_UNAVAILABLE") &&
              !skillId.startsWith("skill:")
            ) {
              throw new RuntimeError(
                error.code,
                `${error.message}\nIf you passed a slug, use the full ID (typically skill:<id>) from skillplane list --primary or skillplane instructions list.`,
              );
            }
            throw error;
          });
        runtime.observeRead(snapshot, agent);
        result = {
          workspace: snapshot.workspace,
          skill: snapshot.skill,
          version: snapshot.version,
          instructions: snapshotInstructions(snapshot),
          manifest: snapshot.bundle.manifest,
        };
        break;
      }
      case "fetch": {
        if (rest.length !== 2 || operands.slice(1).some((arg) => arg.startsWith("--")))
          throw new RuntimeError(
            "ARGUMENT_INVALID",
            "Use skillplane fetch NAME DIR. See skillplane fetch --help.",
          );
        const context = runtime.project(project);
        let workspace = context.primary;
        if (fetchWorkspace !== undefined) {
          const matches = new Map(
            [{ workspace: context.primary, namespace: undefined }, ...context.mounts]
              .filter(
                ({ workspace, namespace }) =>
                  namespace === fetchWorkspace ||
                  workspace.id === fetchWorkspace ||
                  (workspace.provider === "cloud" &&
                    workspace.profile === fetchWorkspace),
              )
              .map(({ workspace }) => [workspaceKey(workspace), workspace]),
          );
          if (matches.size === 0)
            throw new FetchFolderError(
              "FETCH_NOT_FOUND",
              "That workspace is not configured.",
              4,
            );
          if (matches.size !== 1)
            throw new RuntimeError(
              "ARGUMENT_INVALID",
              "Use a workspace ID or a unique mount name.",
            );
          workspace = requireValue(matches.values().next().value);
        }
        if (workspace.provider === "cloud") {
          const alias = workspace.profile;
          if (!runtime.profiles.list().some((profile) => profile.alias === alias))
            throw new FetchFolderError(
              "FETCH_SIGNED_OUT",
              "Run skillplane login or configure an access key.",
              3,
            );
        }
        const controller = new AbortController();
        const onInterrupt = () => controller.abort();
        process.on("SIGINT", onInterrupt);
        process.on("SIGTERM", onInterrupt);
        try {
          const note = await fetchSkillFolder({
            provider: runtime.provider(workspace, agent),
            name: required(0),
            dir: required(1),
            version: fetchVersion,
            digest: fetchDigest,
            path: fetchPath,
            manifestOnly: flags.has("--manifest-only"),
            timeoutMs:
              fetchTimeout === undefined ? undefined : Number(fetchTimeout) * 1000,
            signal: controller.signal,
            progress: (message) => console.error(message),
          });
          console.log(JSON.stringify(note));
        } finally {
          process.removeListener("SIGINT", onInterrupt);
          process.removeListener("SIGTERM", onInterrupt);
        }
        return;
      }
      case "export":
        if (git !== undefined) {
          if (rest.length > 0)
            throw new RuntimeError(
              "ARGUMENT_INVALID",
              "export --git takes only a directory",
            );
          // Every read completes before the directory is touched.
          const tree = await workspaceRepository(
            runtime.provider(runtime.project(project).primary),
          );
          result = {
            exported: true,
            directory: writeWorkspaceRepository(git, tree, flags.has("--force")),
            files: tree.size,
          };
          break;
        }
        if (flags.has("--force"))
          throw new RuntimeError("ARGUMENT_INVALID", "--force requires export --git");
        runtime.exportBundle(
          await runtime
            .provider(runtime.project(project).primary)
            .retrieve(required(0), rest[2]),
          resolve(required(1)),
        );
        result = { exported: true };
        break;
      case "import":
        result = await runtime.importBundle(
          runtime.project(project),
          readSafe(resolve(required(0))),
          required(1),
        );
        break;
      case "sync": {
        if (rest.length) {
          if (rest.length !== 1 || flags.size || target || gitExport)
            throw new RuntimeError("ARGUMENT_INVALID", syncUsage);
          result = await backgroundSync(runtime, project, required(0));
          break;
        }
        const synced = await runtime.syncTargets(project);
        // Instruction records carry kind "instructions"; skill records keep
        // their shape. Adopted targets awaiting publication follow, with state
        // "adopted" and the code that explains why they were left alone.
        result = [...synced.projections, ...synced.instructions, ...synced.pending];
        break;
      }
      case "resolve":
        result = await runtime.resolve(required(0), {
          liveOnly: flags.has("--live-only"),
          cacheOnly: flags.has("--cache-only"),
          agent,
        });
        break;
      case "approve-trust":
        runtime.projections.approve(required(0), required(1));
        result = {
          approved: required(1),
          next: "Run sync to install reviewed metadata before invoking",
        };
        break;
      case "instructions": {
        if (rest[0] === "list" && rest.length === 1) {
          const provider = runtime.provider(runtime.project(project).primary);
          result = (await provider.list("instructions")).map(({ id, slug }) => ({
            name: slug,
            workspace: workspaceKey(provider.workspace),
            skillId: id,
          }));
          break;
        }
        if (rest[0] !== "adopt" || rest.length !== 2)
          throw new RuntimeError(
            "UNKNOWN_COMMAND",
            "Use instructions list or instructions adopt PATH",
          );
        result = await runtime.adoptInstructions(project, required(1), artifact);
        break;
      }
      case "rollback": {
        const id = instructionTargetId(required(0), (target) =>
          runtime.projections.instructions.known(target),
        );
        if (id) {
          result = runtime.rollbackInstructions(id, flags.has("--force"));
          break;
        }
        if (flags.has("--force"))
          throw new RuntimeError(
            "ARGUMENT_INVALID",
            "--force applies to instruction targets",
          );
        result = await runtime.projections.rollback(required(0));
        break;
      }
      case "uninstall": {
        const id = instructionTargetId(required(0), (target) =>
          runtime.projections.instructions.known(target),
        );
        if (id) {
          result = runtime.uninstallInstructions(id, flags.has("--force"));
          break;
        }
        if (flags.has("--force"))
          throw new RuntimeError(
            "ARGUMENT_INVALID",
            "--force applies to instruction targets",
          );
        runtime.projections.uninstall(required(0));
        result = { uninstalled: required(0) };
        break;
      }
      case "doctor":
        result = await runtime.doctor(flags.has("--online"), project);
        break;
      case "usage":
        result = runtime.usage.report();
        break;
      case "usage-upload": {
        const workspace = runtime.project(project).primary;
        const provider = runtime.provider(workspace);
        if (!(provider instanceof CloudWorkspaceProvider))
          throw new RuntimeError(
            "CLOUD_WORKSPACE_REQUIRED",
            "Local workspace events remain local; select an explicit cloud primary to upload its events",
          );
        const membership = new Set((await provider.list()).map((skill) => skill.id));
        result = {
          uploaded: await runtime.usage.upload(async (events) => {
            const ids: string[] = [];
            for (const event of events)
              ids.push(await provider.reportUsage(event, membership));
            return ids;
          }, workspaceKey(workspace)),
        };
        break;
      }
      case "usage-record": {
        const event = json(required(0)) as UsageEvent;
        if (!["skill_action_called", "skill_completion_reported"].includes(event.type))
          throw new RuntimeError("EVENT_TYPE_INVALID");
        runtime.usage.record({
          ...event,
          installationId: requireValue(store.get<string>("installation")),
          modelTrust: "caller-declared",
          confidence:
            event.type === "skill_completion_reported" ? "reported" : "observed",
        });
        result = { recorded: event.id };
        break;
      }
      case "usage-consent":
        if (!["on", "off"].includes(required(0)))
          throw new RuntimeError("CONSENT_INVALID");
        store.set("analytics:consent", rest[0] === "on");
        result = runtime.usage.report();
        break;
      default: {
        const catalog = await runtime.catalog(
          projectSchema.parse(runtime.project(project)),
        );
        const match = catalog.find((i) => i.name === command);
        if (!match) throw new RuntimeError("UNKNOWN_COMMAND");
        const snapshot = await match.provider.retrieve(match.skillId);
        runtime.observeRead(snapshot, agent, true);
        result = {
          source: "live-cli",
          version: snapshot.version,
          instructions: snapshotInstructions(snapshot),
        };
        break;
      }
    }
    console.log(JSON.stringify(result, null, 2));
  } finally {
    store.close();
  }
}
if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href
) {
  main().catch((error: unknown) => {
    if (error instanceof AmendFolderError) {
      console.error(error.message);
      process.exitCode = error.exitCode;
      return;
    }
    // Transport errors can contain request credentials; emit only our safe codes.
    const line = JSON.stringify({
      error:
        error instanceof RuntimeError ? error.code.toLowerCase() : "request_failed",
      message:
        error instanceof RuntimeError && error.code !== "CLOUD_REQUEST_REJECTED"
          ? error.message
          : "Request failed validation or authorization; inspect inputs and run doctor",
    });
    if (
      error instanceof FetchFolderError &&
      (error.code === "FETCH_TIMEOUT" || error.code === "FETCH_INTERRUPTED")
    ) {
      process.stderr.write(line + "\n", () => process.exit(error.exitCode));
      return;
    }
    console.error(line);
    process.exitCode = error instanceof FetchFolderError ? error.exitCode : 1;
  });
}
