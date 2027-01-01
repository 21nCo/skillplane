# Global control plane and regional workspace cells

Skillplane has one public identity: `https://app.skillplane.dev` is the AuthFn
issuer and `https://mcp.skillplane.dev/mcp` is the MCP resource. Public clients
never receive a regional hostname. The public Workers are gateways; regional
Workers are private service-binding targets.

The production topology is declared in
`deployment/topology.production.json`. Region IDs are Skillplane identifiers,
not provider region names. The initial manifest has `in-south` and `us-east`,
and requires a separate Postgres database and private bundle store per cell.

## Ownership boundaries

The global control database owns users, sessions, AuthFn/OAuth state, workspace
metadata and membership, invitations, service principals, the authoritative
workspace placement directory, the resource-to-workspace routing projection,
DataFn permission-directory records, replay nonces, public skill projections,
control-plane audit records, and topology/migration state.

A regional database owns skills and versions, contexts and notes, amendments,
regional audit and analytics, idempotency records, background jobs, GitHub
App installation bindings, and its projection outbox.
Its bundle store contains private and workspace-visible bundles. There are no
cross-database foreign keys. A regional `workspace_id` or `user_id` is an
opaque, service-validated reference to global state.

Published public bundles are copied into the global public store by digest.
The projector verifies the regional bytes, performs an immutable destination
write, reads and verifies the destination, and only then updates the global
metadata/search projection. A regional outbox event is accepted only when its
region and fencing epoch still match the active placement.

Each cell runs the exported `drainRegionalProjectionOutbox` consumer against
its regional database. The consumer atomically leases only the oldest pending
event for each workspace, applies the digest-verified global projection, and
acknowledges it afterward. A terminated worker's lease expires for retry;
attempt count and a redacted error code remain operator-visible. Repeated
publication is safe because global object keys are content-addressed and the
metadata write is an upsert. A failed event blocks later events for the same
workspace while unrelated workspaces continue.

Workspace publishing rules (`workspace_publishing_rules`, migration `0064`),
review notice settings (`workspace_review_notices`) and delivery state
(`review_notice_deliveries`, migration `0067`) reside in the workspace's
regional database and move with it.

Each cell also drains its regional `background_jobs` queue (migration `0055`).
On every projection tick, after projection and retention, the worker claims
due jobs on its own time budget with `FOR UPDATE SKIP LOCKED` and a lease; an
expired lease is reclaimed. Delivery is at least once, so handlers must be
idempotent. A failed attempt is retried with exponential backoff capped at one
hour, and a job becomes `dead` after its maximum attempts (8 by default,
overridable per kind). Operators list a workspace's failed and dead jobs with
`listFailedBackgroundJobs`, which never returns payloads.

This design can state that new regional workspace data is written to the
selected home cell. It must not be described as comprehensive legal data
residency: global identity, membership, routing, public projections, audit
metadata, backups, logs, and provider control-plane metadata remain outside
the regional workspace store.

## Routing and threat model

The placement directory is a linearizable compare-and-set authority with one
writable home and a monotonically increasing epoch. Gateways authenticate and
authorize against global state before resolving placement. They dispatch only
through a private service binding and sign a short-lived assertion containing
the workspace, region, epoch, request ID, method/path, audience, expiry, and a
single-use nonce. Cells verify the signature, audience, placement, epoch, and
nonce before local execution. Caller-supplied internal headers are removed at
public ingress. Cell responses and errors never contain a cell host or storage
destination.

The routing keyring contains one active key and at most two verification-only
keys. Routing keys must be independent of AuthFn and OAuth secrets. Replay
claims are durable in the global database; an in-memory replay cache is not a
production substitute.

AuthFn remains the sole identity/session framework and is configured with its
multi-region plugin. Skillplane uses a global identity authority; the plugin's
canonical-gateway runtime is available when the public edge and the private
control Worker are separated. DataFn supplies placement, signed routing,
permission projection, replay prevention, and fenced migration semantics for
workspace data. Skillplane composes these contracts and does not fork them.

Cloudflare is one adapter, not an application contract. The checked-in
Cloudflare renderer maps the manifest to canonical custom-domain gateways and
private service-bound cells. An alternative platform can bind the same
`RegionalCellRegistry`, placement directory, replay store, and immutable
publication interfaces to mutually authenticated private HTTP/RPC endpoints,
a strongly consistent PostgreSQL-compatible directory, regional SQL stores,
and S3-compatible object stores. The internal RPC transport must preserve the
request method/path and signed assertion, reject public ingress at cells, and
must never advertise its endpoint to clients.

## Failure behavior and SLOs

Routing fails closed:

- missing/invalid credentials: `401`; missing membership/scope: `403`;
- unknown resource/workspace: safe `404` with no placement detail;
- moving or stale epoch: retryable `409`; no old-cell fallback;
- control database, placement, keyring, replay store, or cell unavailable:
  safe `503`; no best-effort regional write;
- a global public projection may continue serving its last verified immutable
  version while a regional cell is unavailable; unpublished/private data may
  not use this path.

Targets: gateway routing p95 under 100 ms excluding regional execution,
placement lookup p99 under 50 ms, control-plane availability 99.95%, regional
cell availability 99.9%, and projection lag p99 under 60 seconds. Alert on
`DATAFN_NAMESPACE_MOVING` older than 15 minutes, any stale-epoch write attempt,
assertion verification/replay failures above baseline, projection lag over 60
seconds, outbox oldest age over five minutes, cell dispatch failures, or
placement cache disagreement.

Every routing/migration log must include request ID, workspace ID (or a stable
non-secret hash where required), region ID, epoch, route family, outcome, and
latency. Never log assertion values, credentials, bundle bytes, database URLs,
internal service targets, or routing keys.

## Workspace move runbook

1. Confirm source placement is `active`, target capacity is healthy, both
   bundle stores are private, backups are current, and no other move is active.
2. Create a `workspace_migration_runs` record and use DataFn's fenced migration
   transition. The first compare-and-set changes the placement to `moving` and
   increments the epoch. Gateways must now return retryable `409` for writes.
3. Quiesce source writes and drain its permission/publication outboxes. After
   placement is fenced, use a short table barrier only to drain transactions
   that entered before the fence; release it before retaining the
   workspace-filtered repeatable-read snapshot so other workspaces remain
   writable during copy and verification.
4. Copy every regional table row for the workspace and every referenced bundle
   to the target. Do not copy global identity or membership tables.
5. Verify row counts per table, stable logical checksums, bundle count/bytes,
   and every bundle digest. Store each check and its source/target values in the
   migration evidence.
6. Rebuild the global resource and permission projections, warm the target, and
   atomically change placement to target `active` with another higher epoch.
   Invalidate gateway caches and probe an authenticated read and write.
7. Retain the source as read-only recovery data until the rollback window
   expires. Record the final epoch, timings, checks, and probe results.

Dynamic-table copies allocate new target values for globally unique sequence
keys and propagate them through foreign keys, including shared primary/foreign
keys. These IDs can change even when no existing target row collides. Sequence
restarts reserve space beyond incoming rows, existing rows, and cached sequence
allocations; gaps are expected. Target dynamic-table writers wait for the copy
transaction. Cyclic key dependencies, cycling sequences, incompatible sequence
directions, and references to remapped keys outside the workspace are rejected
before the copy transaction commits.

Verification compares complete transformed row images and checks foreign-key
relationships before committing the copy. Completed migration journals contain
`database:v2:` checksums so an interrupted cutover can verify the copy after a
process restart. Older journals without these complete checksums require exact
source/target equality; excluded-key checksums are not accepted as proof.

The database regression matrix covers fresh and populated targets, multiple
incoming keys, cached allocations, shared keys, descending sequences, integers
above JavaScript's safe range, retries, move-back, restart verification, changed
relationships, rollback cleanup, and rejection of cycling sequences. Separate
tests cover the original applied 0043 migration and maintenance of active tenants
while migrated source rows remain fenced.

If copy or validation fails, DataFn invokes the rollback hook: keep the target
fenced, restore the source as the only active home with a higher epoch,
invalidate caches, resume the source, verify read/write probes, and record the
failure plus rollback evidence. A rollback drill is complete only when it
demonstrates that a stale target assertion and a stale source assertion are
both rejected after the final transition.

## Combined-database cutover

The initial conversion is a batch of the same fenced workspace move, not a
schema-only role change. `db:migrate:topology` retains the combined database's
regional tables while it creates the control schema and records
`topology_cutover_state=copying`. Database triggers then allow compatibility
writes only for workspaces whose placement is still `legacy` and `active`.
Each workspace is quiesced, copied into the first declared cell, checked table
by table and bundle by bundle, rollback-drilled, and promoted with a higher
placement epoch. The legacy application therefore cannot resume source writes
after promotion.

Before control ownership is finalized, the command copies every published
version of every currently public skill from the regional bucket to the global
public bucket. Source and destination SHA-256 digests must both match before
the metadata row becomes visible. Only after all placements are active in the
declared cell and all public projection copies succeed does the command mark
the cutover complete. A retry verifies already-promoted workspaces instead of
trusting placement state alone.

The conversion has two steps, and the first never removes data.

### Step 1: move and keep the old tables

`pnpm db:migrate:topology` ends with the old regional tables still in the
control database. One transaction closes them for writing, records them, and
sets `topology_cutover_state` to `complete`. The record holds the source
commit, the database fingerprints, the completion time, and the exact list of
kept tables.

- Triggers on every kept table refuse `INSERT`, `UPDATE`, `DELETE`, and
  `TRUNCATE` with SQLSTATE `55000` for every role, including the table owner
  and sessions with `session_replication_role = replica`. The table owner or a
  superuser can still disable or drop the triggers, or alter or drop a table.
  The ownership check reports a missing table, a disabled trigger, or a kept
  table that inherits from or is a parent of a table outside the kept ones.
- Running the command again, or a later release, copies nothing and keeps the
  tables. The ownership check of a release accepts exactly the recorded tables
  and refuses every other regional table (`CONTROL_TABLE_PRESENT`).
- No migration drops a regional table that holds rows from a control database
  (`CONTROL_REGIONAL_TABLE_HAS_ROWS`), and none prunes it while the state is
  `copying` (`TOPOLOGY_CUTOVER_IN_PROGRESS`). While the tables are kept, the
  control database accepts only control migrations.
- Never run the command from a revision without migration
  `0068_control_kept_topology_tables.sql` after the move: that code drops the
  old tables without a comparison. The release workflow already rejects tags
  older than the last accepted release.

### Step 2: compare, then remove the old tables

Pause application and background writes before taking the comparison snapshot.
Keep writes paused through the move and comparison. Use the same clean
revision and database configuration for all three commands. Create an
owner-only directory outside the checkout for each run, then capture the
before snapshot:

```bash
mkdir -m 700 /path/to/cutover-check
pnpm db:compare:topology before --output /path/to/cutover-check/before.json \
  --key /path/to/cutover-check/key
pnpm db:migrate:topology
pnpm db:compare:topology compare --before /path/to/cutover-check/before.json \
  --key /path/to/cutover-check/key --run RUN_FROM_BEFORE_COMMAND \
  --output /path/to/cutover-check/comparison.json
```

The before file holds keyed row fingerprints, counts, and schema information.
Keep the key file private and provide the run identifier printed by the before
command. Both commands read the databases without writing to them. The
comparison checks the regional copies, the control records, and the checksum
and size of each version's regional bundle and each public bundle published
by the move. It ties each workspace's journal checks to the copied rows and
files. It accepts a single built-in retry with a complete rollback record.
If a resumed move leaves attempts the comparison cannot account for, start a
fresh run from the verified state before the move.

After the comparison passes, a person removes the old tables. No workflow
runs this command:

```bash
pnpm db:remove-old-tables:topology --comparison /path/to/cutover-check/comparison.json
```

It uses the same database variables as the move. The file is the result of the
comparison:

```json
{
  "schemaVersion": 1,
  "kind": "skillplane-topology-comparison",
  "result": "pass",
  "differences": 0,
  "comparedAt": "2026-12-30T00:00:00.000Z",
  "sourceCommit": "<cutover.sourceCommit>",
  "cutover": { "id": "legacy-to-cells", "completedAt": "<cutover.completedAt>" },
  "databaseFingerprints": {
    "control": "<cutover.databaseFingerprints.control>",
    "cells": { "<region>": "<cutover.databaseFingerprints.cells.<region>>" }
  },
  "before": { "sha256": "<sha256>" },
  "after": { "sha256": "<sha256>" }
}
```

The comparison command binds the result to the completed cutover and writes
the result file only after every check passes.

The command removes nothing when the file is missing, has an unknown, missing,
or repeated field, reports a difference, or names another commit, cutover, or
database. It also refuses when a workspace is not active in a declared cell,
when a cell lacks a regional table, or when the kept tables are not exactly the
recorded, closed ones. Otherwise one transaction drops exactly the recorded tables,
without `CASCADE`, and records the removal and the checksums of the comparison.
From then on the control database may hold no regional table at all. Running the
command again reports `alreadyRemoved` and changes nothing.

If either command stops in the middle, fix the cause and run the same command
again:

| Stopped                                    | State                                         | Next run                                     |
| ------------------------------------------ | --------------------------------------------- | -------------------------------------------- |
| During the copy                            | `copying`, old tables untouched               | Verifies the copied workspaces and continues |
| After completion, before the safety record | `complete`, old tables kept and closed        | Copies nothing and writes the safety record  |
| During the removal                         | Unchanged, because the transaction rolls back | Checks everything again, then removes        |
| After the removal                          | Tables removed and recorded                   | Reports `alreadyRemoved`                     |

## Regional outage and control-plane outage

For a regional outage, do not redirect writes to another cell. Return `503`,
preserve the placement, and restore the cell. Promote a recovered copy only via
the normal fenced move protocol with database and bundle verification. Global
public projections remain read-only and may serve last verified content.

For a control-plane outage, all new sessions, membership changes, placement
lookups, replay claims, and regional writes fail closed. Do not bypass the
gateway or extend assertion TTLs. Restore the control database, verify placement
epochs against cell logs, purge expired nonces/caches, and probe both cells
before reopening traffic.

## Routing-key rotation

1. Generate a new independent key and add its ID as verification-only on every
   gateway and cell. Deploy and verify all cells accept assertions signed by the
   old active key.
2. Change `activeKeyId` at gateways, retain the old key for verification, and
   deploy. Confirm new-key success in every cell and no unknown-key errors.
3. Wait longer than the maximum assertion TTL plus clock skew and deployment
   propagation window. Remove the old key from gateways and cells. The manifest
   must never contain more than three verification key IDs.
4. Record key IDs, deployment versions, timestamps, probes, and rollback result
   in the control-plane audit trail. Never record secret material.

## Compatibility mode

Without `SKILLPLANE_TOPOLOGY`, runtime configuration creates an explicit
single-cell compatibility topology over the legacy `HYPERDRIVE` and
`SKILL_BUNDLES` bindings. It preserves local development and rollback behavior
but does not make multi-region or residency claims.

### Atomic publication during topology migration

The operator migration adapter uses R2 S3 `PutObject` with `If-None-Match: *`
for immutable public bundles. An existing object is verified byte-for-byte;
a conflict or provider error fails closed, with no unconditional-write fallback.
Configure `CLOUDFLARE_ACCOUNT_ID`, `SKILLPLANE_R2_ACCESS_KEY_ID`, and
`SKILLPLANE_R2_SECRET_ACCESS_KEY` before moving or comparing data. Create an
[R2 S3 token](https://developers.cloudflare.com/r2/api/tokens/) with **Object
Read & Write** scoped to the legacy, destination cell, and public bundle buckets.
The adapter reads legacy bundles, reads and writes destination bundles, deletes
attempt-specific drill bundles during rollback, and creates and reads public
bundles. After an interrupted drill DELETE, rerun the move and comparison
with writes still paused. A normal rollback retains immutable destination
bundles for the next copy. Both migration commands validate the S3
configuration before changing data. Keep these credentials in the operator
environment.

Follow workspace progress through the `phase` and `status` columns in
`workspace_migration_runs`. Rollback drills are recorded with phase
`rollback-drill` and the restored source epoch. Recovery reuses proof only for
that exact epoch and source/target pair; otherwise it completes a pre-activation
drill before the real move. A recovered post-activation move without proof fails
closed. Topology completion rejects legacy moves without certified final-epoch
migration evidence; an old successful-looking placement is not enough.

Topology safety evidence also binds the Cloudflare account ID and the public and
per-region R2 bucket names used by migration. Deployment compares these with its
rendered bindings and rejects changed resources or older evidence without bucket
identities. Generate fresh evidence for the intended resource set before deployment.
