import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { after, before, describe, it } from "node:test";
import { parseDirectPostgresUrl } from "./lib/production-deployment.mjs";
import {
  dumpPostgres,
  extensionsLeftOut,
  listBackupArchive,
} from "./production-backup.mjs";
import { restoreProductionBackup } from "./restore-production-backup.mjs";

const image = "postgres:18-alpine";
// Far more than a pipe holds, so an early exit closes it while it is written.
const dump = Buffer.alloc(8 * 1024 * 1024, 1);
const header = (entries) => `;
; Archive created at 2026-12-30 00:00:00 UTC
;     dbname: made_up
;     TOC Entries: ${entries}
;     Dumped from database version: 18.0
;
; Selected TOC Entries:
;
`;
const entries = `1; 0 0 ENCODING - ENCODING 
2; 1259 16385 TABLE public skills owner
;	depends on: 1
3; 0 16385 TABLE DATA public skills owner
`;

describe("check of the backup archive", () => {
  const path = process.env.PATH;
  let directory;

  // Stands in for the Docker client: it reads one byte or everything, writes the
  // list and leaves with the given code.
  async function client({ list, code = 0, readAll = false }) {
    await writeFile(join(directory, "list"), list);
    await writeFile(
      join(directory, "docker"),
      `#!/bin/sh
printf '%s\\n' "$@" > '${directory}/arguments'
${readAll ? "cat > /dev/null" : "head -c 1 > /dev/null"}
cat '${directory}/list'
exit ${code}
`,
      { mode: 0o755 },
    );
  }

  before(async () => {
    directory = await mkdtemp(join(tmpdir(), "skillplane-backup-test-"));
    process.env.PATH = `${directory}${delimiter}${path}`;
  });
  after(async () => {
    process.env.PATH = path;
    await rm(directory, { recursive: true, force: true });
  });

  it("accepts a client that closes the pipe after a complete list", async () => {
    await client({ list: header(3) + entries });
    assert.equal(listBackupArchive(dump, image), 3);
    await client({ list: header(3) + entries, readAll: true });
    assert.equal(listBackupArchive(dump, image), 3);
  });

  it("refuses a closed pipe with another exit code", async () => {
    await client({ list: header(3) + entries, code: 1 });
    assert.throws(() => listBackupArchive(dump, image), /could not read|EPIPE/u);
    await client({ list: header(3) + entries, code: 1, readAll: true });
    assert.throws(() => listBackupArchive(dump, image), /could not read/u);
  });

  it("refuses a list that is cut off", async () => {
    const complete = header(3) + entries;
    for (const list of [
      "",
      header(3),
      complete.slice(0, complete.lastIndexOf("3;")),
      complete.slice(0, -5),
      complete.replace(/^; {5}TOC Entries.*\n/mu, ""),
      complete.replace(/^; {5}Dumped from.*\n/mu, ""),
      `${complete}4; 0 0 COMMENT - EXTRA \n`,
    ]) {
      await client({ list });
      assert.throws(
        () => listBackupArchive(dump, image),
        /archive inventory is invalid/u,
        JSON.stringify(list),
      );
    }
  });

  it("leaves out HypoPG by its exact name and no other extension", async () => {
    const database = parseDirectPostgresUrl(
      "postgresql://test:test-password@127.0.0.1:5432/made_up?sslmode=require",
    );
    const extensionArguments = async (excludedExtensions) => {
      await client({ list: "archive", readAll: true });
      dumpPostgres(database, "00000003-00000001-1", image, excludedExtensions);
      const given = await readFile(join(directory, "arguments"), "utf8");
      return given.split("\n").filter((argument) => argument.includes("extension"));
    };
    assert.deepEqual(await extensionArguments([]), []);
    assert.deepEqual(await extensionArguments(["hypopg"]), [
      "--exclude-extension=hypopg",
    ]);
  });

  it("finds HypoPG in the database that is backed up", async () => {
    const installed = (...names) => ({
      query: async (_sql, [wanted]) => ({
        rows: names
          .filter((name) => wanted.includes(name))
          .map((name) => ({ extname: name })),
      }),
    });
    assert.deepEqual(await extensionsLeftOut(installed("plpgsql"), 18), []);
    assert.deepEqual(await extensionsLeftOut(installed("hypopg", "other"), 18), [
      "hypopg",
    ]);
    // pg_dump learned to leave an extension out in version 17.
    assert.deepEqual(await extensionsLeftOut(installed("plpgsql"), 16), []);
    await assert.rejects(
      extensionsLeftOut(installed("hypopg"), 16),
      /cannot leave out the extension hypopg/u,
    );
  });

  it("refuses to restore a backup that left out anything else", async () => {
    const manifest = join(directory, "made-up.manifest.json");
    for (const excludedExtensions of [["hypopg", "postgis"], ["HypoPG"], "hypopg"]) {
      await writeFile(
        manifest,
        JSON.stringify({
          formatVersion: 1,
          source: { databaseFingerprint: "a".repeat(64) },
          dump: { postgresClientImage: image, excludedExtensions },
          migrations: [],
          r2: { bundleReferenceCount: 0, bundleReferenceDigest: "b".repeat(64) },
        }),
      );
      await assert.rejects(
        restoreProductionBackup(
          ["--manifest", manifest, "--confirm-empty-database", "made_up"],
          { database: null },
        ),
        /leaves out an unknown extension/u,
      );
    }
  });

  it("still reports a client that cannot start", async () => {
    await rm(join(directory, "docker"));
    process.env.PATH = directory;
    try {
      assert.throws(() => listBackupArchive(dump, image), /ENOENT/u);
    } finally {
      process.env.PATH = `${directory}${delimiter}${path}`;
    }
  });
});
