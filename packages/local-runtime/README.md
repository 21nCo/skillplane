# Skillplane CLI

Install, manage, and synchronize versioned AI-agent skills from local or hosted
workspaces. Skillplane is local-first: an offline workspace needs no account,
database, server, or network connection.

- Project skills into Codex or Claude
- Combine one writable primary workspace with ordered, read-only mounts
- Review permission changes before installing updated skills
- Pin, roll back, export, and import immutable skill versions
- Connect to hosted Skillplane workspaces without storing tokens in project files

## Requirements

- Node.js 22.13–24
- macOS or Linux
- macOS Keychain or Linux Secret Service only when using hosted credentials

## Install

```bash
npm install --global skillplane
skillplane --help
```

## Quick start

From the project where you want agent skills to be available:

```bash
skillplane init Personal --target codex
skillplane list
skillplane sync
skillplane doctor
```

Use `--target claude` instead to create a Claude skill projection. Initialization
creates a local primary workspace and a project `skillplane.json`. Private runtime
state defaults to `~/.skillplane`; select another location with
`SKILLPLANE_HOME` or `--home`.

Local workspaces work entirely offline. Skillplane writes only to the configured
primary workspace; mounted workspaces remain read-only.

## Create and retrieve a local skill

Create a request file such as `new-skill.json`:

```json
{
  "slug": "review",
  "name": "Review",
  "description": "Review changes carefully",
  "instructions": "Read the changes and explain concrete problems.",
  "idempotencyKey": "create-review-1"
}
```

Create the skill, capture its returned `skillId`, and use it to retrieve the
published version before syncing:

```bash
created_skill=$(skillplane create new-skill.json) &&
  skill_id=$(printf '%s\n' "$created_skill" |
    node -p 'JSON.parse(require("node:fs").readFileSync(0, "utf8")).skillId') &&
  skillplane retrieve "$skill_id" &&
  skillplane sync
```

For an existing skill, run `skillplane list --primary` and copy its `skillId`.
The full ID looks like
`skill:00000000-0000-4000-8000-000000000001`.
Use `skillplane instructions list` to find IDs for instructions documents.

Every published version is immutable. Amendments are based on an exact version
and remain reviewable instead of silently replacing existing content.

## Hosted workspaces

For interactive use, run `skillplane login work` on each computer and approve
the browser prompt. Use the alias `work` in your cloud workspace configuration.
Omitting the alias uses `default`. To open the sign-in link yourself, use
`skillplane login work --no-browser` and open the link on the same computer
within five minutes. The CLI requests only `skills:read`, which
follows the signed-in account's workspace memberships. Your project selects
which workspace and skills to sync. The CLI uses a temporary loopback callback
and PKCE, then keeps the session in macOS Keychain or Linux Secret Service.
Background reads refresh expiring credentials without opening the browser.

Run `skillplane logout work` online to revoke the session and clear its saved
credential. If the server refuses the saved session (`oauth_refused`), run
`skillplane login work` again. It replaces the saved session. If the server
cannot be reached (`oauth_unavailable`), the session stays saved and the next
run tries again. Logging out keeps local copies. Use `skillplane sync disable`
to stop scheduled reads.

For CI and headless automation, pipe an API key from your secret manager:

```bash
secret-manager-command | skillplane profile add ci https://mcp.skillplane.dev/mcp ACCOUNT_ID
skillplane profile list
```

API keys pass through standard input and are stored in the operating system's
credential store. They are never accepted as command arguments or written to
`skillplane.json` or the local SQLite database.

Configure hosted primary workspaces and read-only mounts with:

```bash
skillplane configure path/to/workspace-config.json
skillplane list
skillplane sync
```

See the
[local-first workspace guide](https://github.com/21nCo/skillplane/blob/main/docs/local-first-workspaces.md)
for the complete configuration format, profiles, collision policies, projections,
trust review, recovery, and observed usage reporting.

## Commands

| Command                              | Purpose                                             |
| ------------------------------------ | --------------------------------------------------- |
| `init [NAME] [--target TARGET]`      | Create a workspace; target is `claude` or `codex`   |
| `configure FILE`                     | Validate and save a project configuration           |
| `profile add ALIAS ENDPOINT ACCOUNT` | Read a hosted credential from standard input        |
| `profile list`                       | List profiles without revealing credentials         |
| `list`                               | Show the ordered visible skill catalog              |
| `list --primary`                     | List skill IDs in the primary workspace             |
| `instructions list`                  | List instructions IDs in the primary workspace      |
| `create FILE`                        | Create a skill in the primary workspace             |
| `retrieve SKILL_ID [VERSION_ID]`     | Read a skill version from the primary workspace     |
| `amend FILE`                         | Propose an exact-base amendment                     |
| `candidates SKILL_ID`                | List pending reviews for a skill                    |
| `decide FILE`                        | Approve or reject an exact review                   |
| `export SKILL_ID FILE [VERSION_ID]`  | Export an immutable bundle                          |
| `export --git DIR [--force]`         | Write published skills as a repository tree         |
| `import FILE KEY`                    | Import a bundle as a new skill                      |
| `sync`                               | Atomically install or update configured projections |
| `resolve PROJECTION_ID`              | Resolve a projected skill from live or cached state |
| `approve-trust ID DIGEST`            | Approve the exact reviewed permission digest        |
| `rollback ID`                        | Restore and pin the previous verified version       |
| `uninstall ID`                       | Remove a verified Skillplane-owned projection       |
| `doctor [--online]`                  | Check ownership, divergence, trust, and freshness   |
| `usage`                              | Show observed usage and coverage disclosure         |
| `usage-upload`                       | Upload queued cloud-workspace events after consent  |
| `usage-record FILE`                  | Record a local action or completion report          |
| `usage-consent MODE`                 | Set explicit event-upload consent to `on` or `off`  |

Global options:

- `--project DIR` selects a project without changing directories.
- `--home DIR` selects the private runtime state directory.
- `--agent PRODUCT` identifies the calling product for retrieval and resolution.
- `resolve` accepts `--live-only` or `--cache-only`.
- `export --git` refuses a non-empty directory unless `--force` is passed; see
  the [workspace repository layout](https://github.com/21nCo/skillplane/blob/HEAD/docs/content/docs/reference/workspace-repository.mdx).

Run `skillplane --help` for the authoritative command summary.

## Background skill sync on macOS

Run these commands from the configured project with the same runtime home you
use for foreground sync. Use a stable installation of Node and the CLI.

```sh
skillplane sync enable
skillplane sync status
skillplane sync disable
```

Enable installs a per-user launchd agent. It checks immediately, at login and
every 30 minutes while logged in. You can close the terminal. The agent runs
the normal skill sync without executing skill scripts. Omit the target’s
`skills` list to discover the visible catalog, or list the names to limit it.
Projects containing instruction file targets require foreground sync.

Status shows registration and the last 20 local results. Successful registration
alone does not mean a sync completed. For a trust request, review the pending
digest with `skillplane doctor` and use the approval steps below. A missing
selected skill, a changed source identity or a changed project stops automatic
refresh. A version pinned by `skillplane rollback` stays until you run
`skillplane sync` yourself. Disable and enable again to accept new project settings or a new
Node or CLI path. Disabling keeps the installed skills and their cached versions.

## Trust and recovery

Skillplane projects self-contained, immutable generations. Permission-expanding
updates wait for approval of their exact digest. A resolver chooses one source—live,
cached, or embedded—and never combines instructions from one version with assets
from another.

Use `skillplane doctor` to inspect local ownership and pending trust. Use
`skillplane doctor --online` when cloud freshness should also be checked.

## Links

- [Skillplane](https://skillplane.dev)
- [Documentation](https://github.com/21nCo/skillplane/tree/main/docs)
- [Local-first workspace guide](https://github.com/21nCo/skillplane/blob/main/docs/local-first-workspaces.md)
- [Issue tracker](https://github.com/21nCo/skillplane/issues)

## License

[MIT](https://github.com/21nCo/skillplane/blob/HEAD/packages/local-runtime/LICENSE)
