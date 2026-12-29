import {
  applyPublicStatsProjectionCheckpoint,
  backfillLegacyPublicSkillProjections,
  globalPublishedBundleKey,
  migrateLegacyWorkspaceBatch,
  PostgresWorkspaceMigrationJournal,
  type CutoverObjectStore,
} from "@skillplane/control-plane";
import { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  closeRegionalTables,
  migrateDatabase,
  recordCompletedMove,
  resolveTestDatabaseUrl,
} from "../../src/index.js";

class MemoryObjects implements CutoverObjectStore {
  readonly objects = new Map<string, Uint8Array>();

  async read(input: string | { readonly key: string }): Promise<Uint8Array> {
    const key = typeof input === "string" ? input : input.key;
    const bytes = this.objects.get(key);
    if (!bytes) throw new Error(`Missing object ${key}`);
    return bytes.slice();
  }

  async put(key: string, bytes: Uint8Array): Promise<void> {
    this.objects.set(key, bytes.slice());
  }

  async putIfAbsent(input: {
    readonly key: string;
    readonly bytes: Uint8Array;
  }): Promise<"created" | "exists"> {
    if (this.objects.has(input.key)) return "exists";
    this.objects.set(input.key, input.bytes.slice());
    return "created";
  }

  async delete(key: string): Promise<void> {
    this.objects.delete(key);
  }
}

async function sha256(bytes: Uint8Array): Promise<`sha256:${string}`> {
  const copy = new Uint8Array(new ArrayBuffer(bytes.byteLength));
  copy.set(bytes);
  const value = new Uint8Array(await crypto.subtle.digest("SHA-256", copy));
  return `sha256:${[...value]
    .map((byte) => byte.toString(16).padStart(2, "0"))
    .join("")}`;
}

async function waitForRegionalRecountFence(
  database: Pool,
  workspaceId: string,
): Promise<void> {
  const deadline = Date.now() + 10_000;
  for (;;) {
    const observer = await database.connect();
    try {
      await observer.query("BEGIN");
      await observer.query(
        `SELECT workspace_id
           FROM regional_workspace_migration_fences
          WHERE workspace_id = $1
          FOR SHARE NOWAIT`,
        [workspaceId],
      );
      await observer.query("ROLLBACK");
    } catch (error) {
      await observer.query("ROLLBACK").catch(() => undefined);
      if (
        error &&
        typeof error === "object" &&
        "code" in error &&
        error.code === "55P03"
      ) {
        return;
      }
      throw error;
    } finally {
      observer.release();
    }
    if (Date.now() >= deadline) {
      throw new Error("Timed out waiting for the regional recount fence");
    }
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

describe("combined database topology cutover", () => {
  const suffix = crypto.randomUUID().replaceAll("-", "").slice(0, 12);
  const legacyDatabase = `skillplane_cutover_source_${suffix}_test`;
  const cellDatabase = `skillplane_cutover_cell_${suffix}_test`;
  const workspaceId = `workspace:cutover-${suffix}`;
  const skillId = `skill:cutover-${suffix}`;
  const lateSkillId = `skill:cutover-late-${suffix}`;
  const versionId = `skill-version:cutover-${suffix}`;
  let admin: Pool | null = null;
  let legacyUrl = "";
  let cellUrl = "";
  let bundleKey = "";
  let bundleDigest: `sha256:${string}` = `sha256:${"0".repeat(64)}`;
  const legacyObjects = new MemoryObjects();
  const cellObjects = new MemoryObjects();
  const publicObjects = new MemoryObjects();

  beforeAll(async () => {
    const testUrl = await resolveTestDatabaseUrl();
    const adminAddress = new URL(testUrl);
    adminAddress.pathname = "/postgres";
    admin = new Pool({ connectionString: adminAddress.toString(), max: 1 });
    await admin.query(`CREATE DATABASE "${legacyDatabase}" TEMPLATE template0`);
    await admin.query(`CREATE DATABASE "${cellDatabase}" TEMPLATE template0`);
    const legacyAddress = new URL(testUrl);
    legacyAddress.pathname = `/${legacyDatabase}`;
    legacyUrl = legacyAddress.toString();
    const cellAddress = new URL(testUrl);
    cellAddress.pathname = `/${cellDatabase}`;
    cellUrl = cellAddress.toString();
    await migrateDatabase(legacyUrl);
    await migrateDatabase(cellUrl, { role: "regional" });

    const bundle = new TextEncoder().encode("canonical legacy public bundle");
    bundleDigest = await sha256(bundle);
    bundleKey = `workspaces/${workspaceId}/skills/${skillId}/bundles/sha256/${bundleDigest.slice("sha256:".length)}.zip`;
    legacyObjects.objects.set(bundleKey, bundle);
    const legacy = new Pool({ connectionString: legacyUrl, max: 1 });
    try {
      await legacy.query(
        `INSERT INTO workspaces (id, workspace_id, slug, name)
         VALUES ($1, $1, $2, 'Cutover fixture')`,
        [workspaceId, `cutover-${suffix}`],
      );
      await legacy.query(
        `INSERT INTO workspace_placements
           (workspace_id, region_id, epoch, state)
         VALUES ($1, 'legacy', 1, 'active')`,
        [workspaceId],
      );
      await legacy.query(
        `INSERT INTO skills
           (id, workspace_id, slug, name, description, tags, visibility,
            published_search_text)
         VALUES ($1, $2, 'public-fixture', 'Public fixture',
                 'Legacy public skill', ARRAY['cutover'], 'public',
                 'canonical legacy public bundle')`,
        [skillId, workspaceId],
      );
      await legacy.query(
        `INSERT INTO skill_versions
           (id, workspace_id, skill_id, revision, semantic_version, status,
            source, content_digest, r2_object_key, bundle_byte_size, manifest,
            change_summary, created_by_actor_type, created_by_actor_id,
            published_at)
         VALUES ($1, $2, $3, 1, '1.0.0', 'published', 'import', $4, $5, $6,
                 $7::jsonb, 'Legacy publication', 'system', $8, now())`,
        [
          versionId,
          workspaceId,
          skillId,
          bundleDigest,
          bundleKey,
          bundle.byteLength,
          JSON.stringify({
            formatVersion: 1,
            digest: bundleDigest,
            byteSize: bundle.byteLength,
            expandedByteSize: bundle.byteLength,
            fileCount: 1,
            files: [],
          }),
          `fixture:${suffix}`,
        ],
      );
      await legacy.query(
        "UPDATE skills SET current_published_version_id = $2 WHERE id = $1",
        [skillId, versionId],
      );
      await legacy.query(
        `INSERT INTO skill_version_files
           (id, workspace_id, skill_version_id, path, content_type, byte_size,
            sha256, r2_object_key)
         VALUES ($1, $2, $3, 'SKILL.md', 'text/markdown', $4, $5, $6)`,
        [
          `skill-version-file:${suffix}`,
          workspaceId,
          versionId,
          bundle.byteLength,
          bundleDigest.slice("sha256:".length),
          `${bundleKey}/SKILL.md`,
        ],
      );
    } finally {
      await legacy.end();
    }
  }, 90_000);

  afterAll(async () => {
    if (!admin) return;
    for (const database of [legacyDatabase, cellDatabase]) {
      await admin.query(
        `SELECT pg_terminate_backend(pid)
           FROM pg_stat_activity
          WHERE datname = $1 AND pid <> pg_backend_pid()`,
        [database],
      );
      await admin.query(`DROP DATABASE IF EXISTS "${database}"`);
    }
    await admin.end();
  }, 30_000);

  it("copies and verifies populated workspaces and keeps the control source", async () => {
    await migrateDatabase(legacyUrl, {
      role: "control",
      initialWorkspaceRegion: "legacy",
      workspaceRegions: ["legacy", "in-south", "us-east"],
      finalizePhysicalOwnership: false,
    });
    const control = new Pool({ connectionString: legacyUrl, max: 3 });
    const cell = new Pool({ connectionString: cellUrl, max: 3 });
    try {
      // Simulate an old compatibility writer creating a skill after migration
      // 0022 took its one-time snapshot but before this workspace is fenced.
      await control.query(
        `INSERT INTO skills (id, workspace_id, slug, name)
         VALUES ($1, $2, 'late-private-fixture', 'Late private fixture')`,
        [lateSkillId, workspaceId],
      );
      const unplacedWorkspaceId = `workspace:cutover-unplaced-${suffix}`;
      await control.query(
        `INSERT INTO workspaces (id, workspace_id, slug, name)
         VALUES ($1, $1, $2, 'Unplaced cutover fixture')`,
        [unplacedWorkspaceId, `cutover-unplaced-${suffix}`],
      );
      await control.query(
        `UPDATE topology_cutover_state
            SET state = 'copying', target_region_id = 'in-south',
                started_at = now(), updated_at = now()
          WHERE id = 'legacy-to-cells'`,
      );
      await expect(
        control.query(
          `INSERT INTO workspaces (id, workspace_id, slug, name)
           VALUES ($1, $1, $2, 'Late unplaced compatibility workspace')`,
          [
            `workspace:cutover-late-unplaced-${suffix}`,
            `cutover-late-unplaced-${suffix}`,
          ],
        ),
      ).rejects.toMatchObject({ code: "55000" });

      const placedWorkspaceId = `workspace:cutover-late-placed-${suffix}`;
      const placedClient = await control.connect();
      try {
        await placedClient.query("BEGIN");
        await placedClient.query(
          `INSERT INTO workspaces (id, workspace_id, slug, name)
           VALUES ($1, $1, $2, 'Late placed gateway workspace')`,
          [placedWorkspaceId, `cutover-late-placed-${suffix}`],
        );
        await placedClient.query(
          `INSERT INTO workspace_placements
             (workspace_id, region_id, epoch, state)
           VALUES ($1, 'in-south', 1, 'active')`,
          [placedWorkspaceId],
        );
        await placedClient.query("COMMIT");
      } catch (error) {
        await placedClient.query("ROLLBACK");
        throw error;
      } finally {
        placedClient.release();
      }
      await control.query(
        `UPDATE workspace_placements
            SET epoch = 2, state = 'moving', moving_to_region_id = 'in-south',
                previous_region_id = 'legacy', migration = $2::jsonb,
                updated_at = now()
          WHERE workspace_id = $1`,
        [
          workspaceId,
          JSON.stringify({
            phase: "moving",
            sourceRegionId: "legacy",
            targetRegionId: "in-south",
            sourceEpoch: 1,
            movingEpoch: 2,
            recoveryFence: 2,
            recoveryOwnerId: "interrupted-cutover",
            recoveryLeaseExpiresAt: 1,
          }),
        ],
      );
      const first = await migrateLegacyWorkspaceBatch({
        control,
        source: control,
        target: cell,
        sourceObjects: legacyObjects,
        targetObjects: cellObjects,
        targetRegionId: "in-south",
      });
      expect(first.migrated).toHaveLength(2);
      const recoveredProof = first.migrated.find(
        (proof) => proof.workspaceId === workspaceId,
      );
      if (!recoveredProof) throw new Error("Missing recovered migration proof");
      const journal = new PostgresWorkspaceMigrationJournal(control);
      const drillLookup = {
        workspaceId,
        sourceRegionId: "legacy",
        targetRegionId: "in-south",
        sourceEpoch: recoveredProof.sourceEpoch,
      };
      expect(await journal.hasCompletedRollbackDrill(drillLookup)).toBe(true);
      expect(
        await journal.hasCompletedRollbackDrill({
          ...drillLookup,
          sourceEpoch: drillLookup.sourceEpoch + 1,
        }),
      ).toBe(false);

      expect(
        first.migrated.find((proof) => proof.workspaceId === workspaceId),
      ).toMatchObject({
        workspaceId,
        sourceRegionId: "legacy",
        targetRegionId: "in-south",
        rollbackTested: true,
      });
      expect(
        first.migrated.find((proof) => proof.workspaceId === unplacedWorkspaceId),
      ).toMatchObject({ rollbackTested: true });
      expect(
        first.migrated
          .find((proof) => proof.workspaceId === workspaceId)
          ?.checks.every((check) => check.matched),
      ).toBe(true);
      await expect(
        control.query<{ region_id: string }>(
          "SELECT region_id FROM workspace_placements WHERE workspace_id = $1",
          [unplacedWorkspaceId],
        ),
      ).resolves.toMatchObject({ rows: [{ region_id: "in-south" }] });

      await expect(
        control.query("UPDATE skills SET name = 'stale write' WHERE id = $1", [
          skillId,
        ]),
      ).rejects.toMatchObject({ code: "55000" });

      const placement = await control.query<{ epoch: string }>(
        "SELECT epoch::text AS epoch FROM workspace_placements WHERE workspace_id = $1",
        [workspaceId],
      );
      const statsEventId = `event:cutover-stats-${suffix}`;
      const eventWriter = await cell.connect();
      try {
        await eventWriter.query("BEGIN");
        await eventWriter.query(
          "SELECT set_config('skillplane.workspace_routing_epoch', $1, true)",
          [placement.rows[0]?.epoch],
        );
        await eventWriter.query(
          `INSERT INTO regional_projection_outbox
             (id, workspace_id, event_type, payload, fencing_epoch, sequence)
           VALUES ($1, $2, 'public_stats.skill_count_changed', $3::jsonb, $4, 1)`,
          [
            statsEventId,
            workspaceId,
            JSON.stringify({ workspaceId, delta: 1 }),
            placement.rows[0]?.epoch,
          ],
        );
        await eventWriter.query("COMMIT");
      } catch (error) {
        await eventWriter.query("ROLLBACK");
        throw error;
      } finally {
        eventWriter.release();
      }
      const projectionPromise = backfillLegacyPublicSkillProjections({
        control,
        regional: cell,
        regionalObjects: cellObjects,
        publicObjects,
        regionId: "in-south",
      });
      // Observe both locks deterministically while the recount waits for this
      // pre-fence projection delta.
      await waitForRegionalRecountFence(cell, workspaceId);
      await expect(
        control.query(
          `SELECT workspace_id
             FROM workspace_placements
            WHERE workspace_id = $1
            FOR SHARE NOWAIT`,
          [workspaceId],
        ),
      ).rejects.toMatchObject({ code: "55P03" });
      const event = await cell.query<{
        id: string;
        workspace_id: string;
        event_type: "public_stats.skill_count_changed";
        payload: { workspaceId: string; delta: number };
        fencing_epoch: string;
        sequence: string;
      }>(
        `SELECT id, workspace_id, event_type, payload,
                fencing_epoch::text, sequence::text
           FROM regional_projection_outbox
          WHERE id = $1`,
        [statsEventId],
      );
      const pendingEvent = event.rows[0];
      if (!pendingEvent) throw new Error("Stats projection fixture is missing");
      await applyPublicStatsProjectionCheckpoint({
        database: control,
        eventId: pendingEvent.id,
        workspaceId: pendingEvent.workspace_id,
        eventType: pendingEvent.event_type,
        fencingEpoch: Number(pendingEvent.fencing_epoch),
        sequence: Number(pendingEvent.sequence),
        agentSkillUses: 0,
        totalSkills: pendingEvent.payload.delta,
      });
      await cell.query(
        `UPDATE regional_projection_outbox
            SET processed_at = now()
          WHERE id = $1`,
        [statsEventId],
      );
      const projection = await projectionPromise;
      expect(projection.projected).toBe(1);
      expect(projection.reconciledWorkspaces).toBe(3);
      await expect(
        control.query<{ total_skills: string }>(
          `SELECT total_skills::text AS total_skills
             FROM public_stats_counters
            WHERE id = $1`,
          [workspaceId],
        ),
      ).resolves.toMatchObject({ rows: [{ total_skills: "2" }] });
      await cell.query(
        "DELETE FROM regional_projection_outbox WHERE id = $1 AND processed_at IS NOT NULL",
        [statsEventId],
      );
      const publicKey = globalPublishedBundleKey({
        workspaceId,
        skillId,
        versionId,
        digest: bundleDigest,
      });
      expect(publicObjects.objects.get(publicKey)).toEqual(
        legacyObjects.objects.get(bundleKey),
      );

      await control.query("UPDATE workspaces SET slug = $2 WHERE id = $1", [
        workspaceId,
        `cutover-renamed-${suffix}`,
      ]);
      await expect(
        control.query<{ workspace_slug: string }>(
          `SELECT workspace_slug
             FROM public_skill_projections
            WHERE workspace_id = $1 AND version_id = $2`,
          [workspaceId, versionId],
        ),
      ).resolves.toMatchObject({
        rows: [{ workspace_slug: `cutover-renamed-${suffix}` }],
      });

      const resumed = await migrateLegacyWorkspaceBatch({
        control,
        source: control,
        target: cell,
        sourceObjects: legacyObjects,
        targetObjects: cellObjects,
        targetRegionId: "in-south",
      });
      expect(resumed.migrated).toHaveLength(0);
      expect(resumed.verifiedExisting).toHaveLength(3);
      expect(
        resumed.verifiedExisting.some(
          (entry) => entry.workspaceId === placedWorkspaceId,
        ),
      ).toBe(true);
      expect(
        resumed.verifiedExisting.every((entry) =>
          entry.checks.every((check) => check.matched),
        ),
      ).toBe(true);
      const completion = await control.connect();
      try {
        await completion.query("BEGIN");
        const keptTables = await closeRegionalTables(completion);
        await recordCompletedMove(completion, {
          targetRegionId: "in-south",
          sourceCommit: "a".repeat(40),
          databaseFingerprints: { control: "control", cells: { "in-south": "cell" } },
          keptTables,
        });
        await completion.query("COMMIT");
      } finally {
        completion.release();
      }
      await expect(
        control.query(
          `INSERT INTO workspaces (id, workspace_id, slug, name)
           VALUES ($1, $1, $2, 'Steady unplaced compatibility workspace')`,
          [
            `workspace:cutover-steady-unplaced-${suffix}`,
            `cutover-steady-unplaced-${suffix}`,
          ],
        ),
      ).rejects.toMatchObject({ code: "55000" });

      const steadyWorkspaceId = `workspace:cutover-steady-us-east-${suffix}`;
      const steadyClient = await control.connect();
      try {
        await steadyClient.query("BEGIN");
        await steadyClient.query(
          `INSERT INTO workspaces (id, workspace_id, slug, name)
           VALUES ($1, $1, $2, 'Steady cross-region workspace')`,
          [steadyWorkspaceId, `cutover-steady-us-east-${suffix}`],
        );
        await steadyClient.query(
          `INSERT INTO workspace_placements
             (workspace_id, region_id, epoch, state)
           VALUES ($1, 'us-east', 1, 'active')`,
          [steadyWorkspaceId],
        );
        await steadyClient.query("COMMIT");
      } catch (error) {
        await steadyClient.query("ROLLBACK");
        throw error;
      } finally {
        steadyClient.release();
      }
      await expect(
        control.query("UPDATE skills SET name = 'late stale write' WHERE id = $1", [
          skillId,
        ]),
      ).rejects.toMatchObject({ code: "55000" });
    } finally {
      await Promise.allSettled([control.end(), cell.end()]);
    }

    await migrateDatabase(legacyUrl, {
      role: "control",
      initialWorkspaceRegion: "in-south",
      workspaceRegions: ["in-south", "us-east"],
    });
    const finalControl = new Pool({ connectionString: legacyUrl, max: 1 });
    const finalCell = new Pool({ connectionString: cellUrl, max: 1 });
    try {
      await expect(
        finalControl.query<{
          old_skills: string;
          region_id: string;
          cutover_state: string;
          projected: string;
        }>(
          `SELECT (SELECT count(*)::text FROM skills WHERE id = $2) AS old_skills,
                  placement.region_id,
                  cutover.state AS cutover_state,
                  (SELECT count(*)::text FROM public_skill_projections
                    WHERE workspace_id = $1) AS projected
             FROM workspace_placements placement
             JOIN topology_cutover_state cutover
               ON cutover.id = 'legacy-to-cells'
            WHERE placement.workspace_id = $1`,
          [workspaceId, skillId],
        ),
      ).resolves.toMatchObject({
        rows: [
          {
            old_skills: "1",
            region_id: "in-south",
            cutover_state: "complete",
            projected: "1",
          },
        ],
      });
      await expect(
        finalCell.query<{ count: string }>(
          `SELECT count(*)::text AS count FROM skill_versions
            WHERE workspace_id = $1 AND status = 'published'`,
          [workspaceId],
        ),
      ).resolves.toMatchObject({ rows: [{ count: "1" }] });
    } finally {
      await Promise.allSettled([finalControl.end(), finalCell.end()]);
    }
  }, 120_000);
});
