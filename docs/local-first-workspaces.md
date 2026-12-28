# Local workspaces and agent projections

Skillplane's local client runs on Node 22.13–24 on macOS or Linux. It needs no
cloud account, Postgres, Worker, or network for local workspaces. SQLite stores
transactional metadata; canonical ZIP bundles are immutable and addressed by
SHA-256. Node 22 currently prints an experimental SQLite warning.

## Install and initialize

From a checked-out repository with dependencies installed:

```sh
pnpm client:install
# Ensure ~/.local/bin is on PATH, then in your project:
skillplane init Personal --target codex
# Alternatively: skillplane init Personal --target claude
```

The installer builds one standalone executable and refuses to replace an existing
executable. To test a different destination, build with `pnpm client:bundle`, then
run `node scripts/install-local-client.mjs /your/empty/bin`. It does not download or
execute a remote installation script. The single bundled artifact is suitable for
a future signed bootstrap/desktop installer; release signing and distribution are
separate from installing a source checkout.

Private state defaults to `~/.skillplane`; `SKILLPLANE_HOME` or `--home` selects a
different installation. Credentials never enter that database or `skillplane.json`.
`--project` selects a project without changing directory. Setup is idempotent and
preserves an existing project configuration. `Runtime.setup` and `Runtime.configure`
are the same exported operations for CLI and a future desktop setup frontend.
There is no second desktop authority or separate native desktop application in this
repository.

## Create, retrieve, amend, and review

Create `new-skill.json`:

```json
{
  "slug": "review",
  "name": "Review",
  "description": "Review changes carefully",
  "instructions": "Read the changes and explain problems.",
  "idempotencyKey": "create-review-1"
}
```

```sh
skillplane create new-skill.json
skillplane list
skillplane retrieve SKILL_ID
skillplane sync
```

Creation publishes an initial immutable `1.0.0`, matching the existing cloud domain
service. The returned ID is the stable skill ID. Amendments use the same request
shape as `skill_amend`, excluding `caller` (declared by the CLI), with an exact
`skillId`, `baseVersionId`, idempotency key, bump, digest-checked file changes, and
learning rationale/evidence. Obtain file SHA-256 values from `retrieve`'s manifest.

```sh
skillplane amend amendment.json
skillplane candidates SKILL_ID
skillplane decide decision.json
```

`decision.json` supplies `skillId`, `reviewId`, `expectedUpdatedAt`, `approve`,
`reason`, and `idempotencyKey`. Local review IDs are candidate version IDs. Cloud
review IDs come from the cloud review record. Rejected or superseded bases are
never silently rebased. Local amendments require review; cloud amendments follow
the workspace's existing authorization and approval policies, including trusted
auto-publication. Both reuse the domain's initial bundle construction, file-operation
validation, learning validation, canonicalization, and semantic version arithmetic.

Cloud contexts remain available through existing MCP operations. Local amendments
reject cloud context references rather than pretending that context provenance was
verified locally.

Explicit `export SKILL_ID FILE [VERSION_ID]` and `import FILE IDEMPOTENCY_KEY` move
canonical bundles between authorities. Import creates a new skill identity in the
primary workspace; it does not replicate, merge, or overwrite an existing slug.
`export --git DIR [--force]` writes every current published skill of the primary
workspace as the canonical repository tree described in
[workspace repository layout](content/docs/reference/workspace-repository.mdx).

## Multiple accounts and sources

Register a named profile by piping a bearer token from your secret manager:

```sh
secret-manager-command | skillplane profile add work https://mcp.skillplane.dev/mcp ACCOUNT_ID
skillplane profile list
```

macOS uses Keychain; Linux uses Secret Service through `secret-tool`. There is no
plaintext file fallback. Tokens pass through stdin, never command arguments.
Profiles bind the alias, endpoint, and account identifier; changing that identity
requires a new alias. Rotating a token within the same profile is supported. A
workspace reference includes its immutable workspace ID, endpoint, and profile.
No cloud operation selects a workspace by slug.

Edit a separate configuration document and apply it with `skillplane configure FILE`:

```json
{
  "formatVersion": 1,
  "primary": { "provider": "local", "id": "LOCAL_WORKSPACE_UUID" },
  "mounts": [
    {
      "workspace": {
        "provider": "cloud",
        "profile": "work",
        "endpoint": "https://mcp.skillplane.dev/mcp",
        "id": "workspace:EXACT_ID"
      },
      "namespace": "work"
    }
  ],
  "aliases": {},
  "collisions": "error",
  "targets": [{ "adapter": "codex" }]
}
```

All creation, import, amendment, and review operations use the single explicit
`primary`. Mounts are read sources in order. Same-name skills fail before projection
unless given a namespace, an alias keyed by `QUALIFIED_WORKSPACE/SKILL_ID` from
`list`, or explicit `"collisions": "precedence"`. Precedence gives the primary
priority, then each mount in order. No failure causes a write to another account.

## Supported targets

| Adapter        | Project directory             | User directory              | Invocation / freshness                       |
| -------------- | ----------------------------- | --------------------------- | -------------------------------------------- |
| Claude         | `.claude/skills`              | `~/.claude/skills`          | `/name`; dynamic CLI injection               |
| Codex          | `.agents/skills`              | `~/.agents/skills`          | `$name`; instruction-driven check            |
| Generic export | Explicit `directory` required | Explicit directory required | Host-dependent discovery; instruction-driven |

Use `"scope": "user"` for a user target. `directory` overrides the destination.
Optional `skills` lists visible names to project; omit it to project the catalog.
This also permits separate per-skill pinned policies in multiple target entries.
Names are lowercase and at most 64 characters; use an explicit alias for longer
source slugs. Claude's reserved `synced` name is rejected.

Claude metadata affecting tools, model, invocation, execution context, and hooks is
preserved only after trust review. Targets that cannot represent those restrictions
reject the projection rather than silently dropping them. Generic export requires
a host capable of following directory symlinks and reading sibling resources; it
makes no promise of native slash commands. Capability references:
[Claude skills](https://code.claude.com/docs/en/skills) and
[Codex skills](https://learn.chatgpt.com/docs/build-skills).

## Instruction files

An `instructions` document (a single `AGENTS.md`) can be written to a user-level
agent instructions file. Add `instructions` to the project configuration:

```json
"instructions": [
  { "adapter": "claude", "artifact": "global-agents" },
  { "adapter": "codex", "artifact": "global-agents" },
  { "adapter": "generic", "path": "~/.config/agent/RULES.md", "artifact": "global-agents" }
]
```

| Adapter | Default file          |
| ------- | --------------------- |
| Claude  | `~/.claude/CLAUDE.md` |
| Codex   | `~/.codex/AGENTS.md`  |
| Generic | Explicit `path`       |

`artifact` is the instructions document's visible name: its slug, the
`namespace-slug` of a mounted workspace, or an alias. `path` is absolute or starts
with `~/`; `scope` is `user`. `sync` writes the latest published version's exact
bytes, with no wrapper, by a temporary file in the same directory, `fsync` and
rename. It keeps each version under `.skillplane-projections/instructions/` beside
the file and records the path, version and SHA-256 of the bytes it wrote.

`sync` never overwrites a file it did not write: an existing file with no record
fails with `PROJECTION_COLLISION`, and a file whose bytes no longer match the
recorded digest fails with `PROJECTION_DIVERGED`. Both leave the file untouched and
exit non-zero. Projects that configure the same document may share a file; a
file that holds another project's document is a `PROJECTION_COLLISION` until every
project claiming it removes the target. A deleted file is written again. An
interrupted write is checked by the next `sync` or `doctor`. It is finished only
when the file is the one that write renamed into place, unchanged, and the version
kept for rollback is intact; otherwise the file's existing record stays unchanged (a
first write leaves no record) and the file is left as it is, so a file a user wrote by
hand is never adopted even when it holds the published bytes.
If a file cannot be read or the directory cannot be synced, the write stays unfinished,
and the next run retries it.
A temporary file left by an interrupted or abandoned write is removed; one
that cannot be removed is retried on the next run without failing it. It stays behind
when its directory has not come back within a day, or when an older version left it
without recording its directory.
`sync` checks every destination before it writes any: two instruction files, or an
instruction file and a skill, where one path is or contains the other, and an
instruction file inside a `.skillplane-projections` directory are a
`PROJECTION_COLLISION`, and an unsafe directory above an instruction file stops it
too. `doctor` reports the instruction-file cases; the skill overlap and the unsafe
directory show only when `sync` runs. Removing a target from the configuration leaves its file in place. `doctor`
lists each instruction file as `in-sync`, `diverged`, `missing`, `collision`,
`not-synced`, `unverified` or `adopted`. A collision with a file another project's document
holds names that document, the one configured and the projects that claim it; a
collision with an unmanaged file has no record, so it names only the configured
document. For a configured file, `doctor` resolves the
configured name through the catalog (source order, aliases and the collision
policy) exactly as `sync` does, and reports the error `sync` would raise, such as
`SKILL_NAME_COLLISION`, with the file's own state in `fileState`. Offline, local
workspaces are still read: a name that local workspaces ahead of every cloud source
resolve under the `precedence` policy is decided by them. Any other name is checked
against the document it resolved to at the project's last `sync`, which must still
agree with the local workspaces; otherwise, or after the catalog configuration
changes, it is `unverified`, with the file's own state in `fileState`, until
`doctor --online` or the next `sync`. Cloud workspaces list instructions documents only
when the server supports artifact kinds; an older server has none.

### Adopting an existing instructions file

`skillplane instructions adopt PATH [--artifact SLUG]` hands a file you already
maintain, such as `~/.claude/CLAUDE.md`, to Skillplane. It copies the file byte for
byte to `.skillplane-projections/instructions/<target-id>/backup/`, named by its
SHA-256, and imports the same bytes as a draft of the instructions document: a new
draft-only document, or a review candidate of an existing one in the project's local
primary workspace. A cloud primary is refused with `ADOPT_LOCAL_PRIMARY_REQUIRED`.
`--artifact` defaults to the configured target’s document. For an unconfigured file,
Skillplane removes a trailing `.md` case-insensitively, lowercases the filename,
replaces each run of characters outside `a-z` and `0-9` with a single hyphen, and
trims leading and trailing hyphens. For example, `CLAUDE.MD` becomes `claude`. An unconfigured file
is added to `instructions`, merged into `skillplane.json` as it
is when adopt finishes; a target configured for another document meanwhile is a
`PROJECTION_COLLISION`, and one uninstalled meanwhile is not configured
(`PROJECTION_CHANGED`). Adopt never publishes and never changes the file. Once the
adopted draft is published, `sync` replaces the file, or writes it if it was deleted,
by the same rename and records it. Until then `sync` leaves the file alone and still syncs skills
and every other target: it lists the file with state `adopted` and code
`ADOPTION_PENDING_REVIEW` (or `ADOPTION_INCOMPLETE` when the draft import has not
finished), and `doctor` lists it as `adopted`. A file edited after adoption is a
`PROJECTION_DIVERGED`.

Adopt checks before keeping anything, with the same checks the import applies: a
file that is not UTF-8 is refused with `INSTRUCTIONS_NOT_UTF8`, an empty, blank or
oversized one or one holding NUL characters with `INSTRUCTIONS_INVALID`, and a slug a
skill already holds with `ARTIFACT_SLUG_CONFLICT`, even beside an instructions artifact
of that slug. A configuration `sync` refuses, such as duplicate or overlapping
destinations, is refused with `PROJECTION_COLLISION`. A target the project configuration
cannot hold, such as a 21st instructions target, is refused with
`PROJECT_CONFIG_INVALID`. Each refusal leaves no backup or adoption behind. An interrupted adopt can be run again: it reuses the backup, and a draft that
already holds the file's bytes, including its own import that a review approved
meanwhile, which sync then takes over with no further review. A draft that can no longer be published, because a
review rejected it or another version was published over its base, is replaced by a
fresh one against the current version when adopt runs again; a draft imported for an
adoption that was uninstalled meanwhile is never recorded for a later one.
Adopting the same file again after `uninstall` reuses a candidate still awaiting
review, or imports a new one when the published version has moved on. A file whose
bytes the artifact's published version already holds is still imported as a review
candidate of its own, and `sync` takes the file over only once that candidate is
published. An adopt whose project changed its primary or mounted workspaces meanwhile
is refused with `PROJECTION_CHANGED`; running it again imports into the artifact the
name resolves to now, also when an alias that resolved the name to another artifact
was removed. A file under a configured skill destination is refused with
`PROJECTION_COLLISION`, before anything is kept and again before the target is
configured. The destination of an adoption awaiting review stays reserved: a skill
destination overlapping it is refused with `PROJECTION_COLLISION`, and the project
keeps its claim on the target.

`skillplane rollback TARGET` restores an instruction file's previous version by the
same journaled rename; the next `sync` applies the latest published version again.
The previous version is the latest generation, by the order the generations were
replaced, that differs from the current one: another artifact or version counts even
with the same bytes, while a rewrite of the current version, as after its file was
deleted, does not. A rollback claims the file for no
project, and a rollback interrupted after its rename is finished by the next `sync`
or `doctor` with the same owners it had.
`skillplane uninstall TARGET` restores the adopted original, or removes a file
Skillplane created, and clears the file's projection state; the original's backup
goes with it. The target also leaves the `instructions` of the project that adopted
or synced it, so the next `sync` neither refuses the restored file nor writes the
removed one again; add it back, or adopt the file again, to resume. `TARGET` is the ID `doctor` lists or the file's path; a bare file name such as `AGENTS.md` names a managed or adopted file in the working directory, else a skill projection. Both refuse a
hand-edited file with `PROJECTION_DIVERGED`, one edited back to the original bytes
too; `--force` first copies the edited file into the backup directory, where it stays.
Backups and their directories are synced before adopt records them or a forced
rollback or uninstall replaces the file. Uninstall restores the original's saved mode,
and syncs the file and its directory before the original's backup goes. An uninstall interrupted after it
replaced the file is finished by the next `sync` or `doctor`, which first makes the
replacement or removal durable and otherwise keeps the target managed for a retry; it
also removes the original's backup. While another directory is at the path of the one
the uninstall checked, or the restored file has another hard link, the uninstall stays
pending and `sync`, `adopt` and `rollback` are refused with `PROJECTION_BUSY`. They are
also refused after an interrupted uninstall that recorded no directory and cannot be
confirmed; run `uninstall` again to finish it. Uninstall refuses a file, or a saved
original, that is a hard link to another file with `UNSAFE_FILE`. Uninstall waits for every write to the file that
may still land: it is refused with `PROJECTION_BUSY` while another process's write is
in flight, and with `RECOVERY_PENDING` until an interrupted one is recovered. A write
recovered after an uninstall released the file records and claims nothing. Uninstall, and a
rollback to another document, refuse with `PROJECTION_SHARED` when another project
claims the file, checked again in the same commit that replaces or removes it, and a `sync` that reaches a file being
uninstalled is refused with `PROJECTION_BUSY`. A `sync` that read the configuration
before an uninstall committed never writes or claims the released file again, even
when another project synced the same version there meanwhile; it stops with
`PROJECTION_CHANGED`, and the next `sync` reads the configuration without it.

## Freshness and trust

Each entry points to a self-contained generation with `SKILL.md`, `projection.json`,
and `snapshot/` containing the complete canonical bundle. The manifest records
exact workspace/skill/version identity, canonical digest, synchronization time,
policy, and trust envelope. No resolver program is copied into each skill folder.

A projection chooses exactly one source: live CLI, live MCP, cached CLI, then
embedded snapshot. Matching live digests produce `useEmbedded: true` and no duplicate
instructions. A permitted newer version returns its instructions and exact resource
directory and queues a refresh for the next `sync`; it does not overwrite the
currently parsed host metadata during invocation. Never combine live instructions
with older embedded assets.

Policies in a target:

- `{"mode":"resilient","version":{"kind":"latest"}}`: prefer live, allow disclosed fallback.
- `{"mode":"strict-live","version":{"kind":"latest"}}`: successful live resolution required.
- `{"mode":"pinned","version":{"kind":"pinned","id":"EXACT_VERSION_ID"}}`: never advance.
- `{"mode":"resilient","version":{"kind":"compatible","major":1}}`: latest published version in major 1.

The permission envelope conservatively tracks frontmatter, script-capable files
(including scripts outside `scripts/`), declared destinations, and execution/tool
statements. Changes that expand this envelope create a pending approval. Initial
projections with permission-bearing content also require approval:

```sh
skillplane doctor
skillplane approve-trust PROJECTION_ID EXACT_PENDING_DIGEST
skillplane sync
```

Approval is scoped to an exact digest, never a blanket allow flag. Even approved
frontmatter changes must be installed by `sync` before invoking. This is a
conservative metadata check, not a semantic proof that natural-language instructions
are safe. Skill content is untrusted, and execution still requires host/user
permissions. Ordinary document text changes are permitted by policy; arbitrary
natural-language intent cannot be inferred with certainty.

CLI/MCP absence and expired credentials leave permitted snapshots usable. Cached
and embedded use disclose the exact version and unverified freshness. An access
rejection, digest mismatch, missing version, or trust block is not treated as an
outage. Agents can skip instruction-driven checks: deterministic freshness is not
claimed for Codex or generic targets, or when a host cannot execute Claude injection.
For local authorities, MCP cannot manufacture access to the local-only workspace.

## Ownership, atomicity, and recovery

Generations live in `.skillplane-projections` beside the discovery directory, outside
agent scanning. The visible skill directory is a relative symlink. A fully written,
fsynced generation becomes visible through one atomic symlink rename. Old and new
files never mix. Each skill is atomic; a multi-skill sync may finish some entries
before another fails. Re-running sync safely completes the remaining work.

A SQLite journal survives a crash before the state commit. `doctor`, `resolve`, or
`sync` reconcile a completed swap; a staged but uninstalled generation is retained
for inspection. Hash inventories detect edited/extra files. Existing unmanaged
folders, divergent projections, and symlinks in destination ancestors are refused. On POSIX systems, ancestors must also be owned by the current user or root and must not be writable by other users (root-owned sticky temporary directories are allowed). The runtime shares the current OS user’s security boundary; it does not isolate malicious processes running as that same user.
`rollback ID` restores the previous verified bundle and pins it so the next invocation
does not immediately advance again. An explicit later `sync` uses project policy.
Uninstall removes only the verified owned discovery link. Local authority and old
generations remain intact. Copy/export a projected directory with symlinks
dereferenced when moving it outside its original parent layout.

`doctor --online` additionally checks source freshness and credentials. Offline
`doctor` checks ownership, missing/corrupt content, pending approvals/refreshes, CLI
availability, and local project collisions; cloud catalog checks are explicitly
marked unchecked.

## Honest observed analytics

`skillplane usage` reports installation, resolution, observed invocation, instrumented
action, completion report, and independently verified success as separate event types.
Delivery mode, confidence, declared agent/model, and pseudonymous installation are
separate fields. Projection installation never increments an invocation counter.
Retrieval success does not establish task success. Disconnected embedded invocations
cannot be counted and are explicitly excluded from completeness claims.

Events queue transactionally and remain local by default. `usage-record FILE` accepts
an instrumented action or completion event, with the full event fields displayed by
the exported `usageEventSchema`; it cannot assert independently verified success.
Only the independent-verifier integration can record that local event type. Cloud
MCP rejects verified-success assertions from client uploads.

```sh
skillplane usage-consent on
skillplane usage-upload
skillplane usage-consent off
```

Upload selects events for the exact primary **cloud** workspace, sends authenticated
`skill_usage_report` requests, and marks only acknowledged IDs uploaded. Per-event
receipts make retries idempotent, including loss of a batch acknowledgment. Cloud
stores client events with `reported` confidence regardless of client claims. Local
workspace events remain local; no implicit workspace association or identity upload
is performed. The cloud dashboard describes its observed API/MCP coverage.

Ephemeral agents still use MCP discovery, retrieval, creation, amendments, contexts,
and usage reporting with scoped credentials. They require no local database or
projection. Native invocation syntax remains a host capability.

## Verification

```sh
pnpm --filter skillplane test:unit
pnpm --filter skillplane typecheck
pnpm test:mcp:contract
NODE_OPTIONS=--conditions=development pnpm --filter @skillplane/mcp exec vitest run tests/integration/local-provider-contract.test.ts
```

The local suite includes a packaged executable installed into a temporary directory,
offline authority, immutable amendments, multi-account routing, trust expansion,
projection interruption recovery, ownership/symlink security, and analytics replay.
The MCP integration suite uses the repository's disposable test database to exercise
the actual cloud domain and authorization contracts.

Usage uploads require an explicit cloud workspace even after consent. Local workspace events remain local. Uploads acknowledge each event independently; invalid durable payloads and deterministic server validation failures are retained in quarantine and counted by `usage`. Transient failures remain pending.

Local projections and offline authority currently support v1 bundles. V2 composition requires native MCP `skill_resolve`, which returns the pinned dependency closure and verification obligations. Local projection, live refresh into a local projection, and offline v2 creation fail with `COMPOSITION_RESOLUTION_REQUIRED`; they never execute only the parent while omitting its dependencies. Cloud creation/import preserves v2 metadata.

### Reconciling changed projections

When a configured source changes at an existing destination, `sync` atomically replaces the link only if the current project exclusively owns it. A user-scoped projection referenced by another project remains installed when one project removes its target; changing its source requires the other project to release it first. Ownership is recorded with each completed installation so interrupted batches can recover. Missing owned links are recreated by `sync` or removed from runtime state when excluded. Existing links or files that differ from the owned projection still fail closed.

Shared destinations must keep identical versions and target policies. Sync refuses content or policy changes, and rollback refuses a shared destination, until only one project owns it; identical sharing and missing-link repair remain allowed. ID-only CLI uninstall rejects shared projections. Removing a target from one project's configuration releases only that project's ownership; final removal clears all ownership records. Uninstall and swap use the same SQLite writer lock, including recovery.

The runtime migrates legacy ownership lists and ownerless historical records in one SQLite transaction, then uses indexed ownership rows for discovery and cleanup. Existing per-projection owners take precedence over the historical installer so a released owner is not resurrected. This local metadata migration needs no cloud database change.
