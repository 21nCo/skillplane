import { createHash } from "node:crypto";
import type { MigrationSqlClient } from "./concrete-migration.js";

export const checksumPortionRows = 32;
export const checksumPortionBytes = 8 * 1024 * 1024;

// The caller owns the transaction. Each cursor retains the state of its SELECT
// across FETCH calls, even in the copy's READ COMMITTED transaction.
export async function* readPostgresRows<Row extends Record<string, unknown>>(
  client: Pick<MigrationSqlClient, "query">,
  sql: string,
  parameters: readonly unknown[] = [],
  portionRows = 1024,
): AsyncGenerator<Row> {
  if (!Number.isSafeInteger(portionRows) || portionRows < 1) {
    throw new RangeError("PostgreSQL cursor portion must be a positive integer");
  }
  const cursor = "skillplane_row_portion";
  await client.query(`DECLARE ${cursor} NO SCROLL CURSOR FOR ${sql}`, parameters);
  try {
    for (;;) {
      const { rows } = await client.query<Row>(`FETCH FORWARD ${String(portionRows)} FROM ${cursor}`);
      yield* rows;
      if (rows.length < portionRows) break;
    }
  } finally {
    // If FETCH aborted the transaction, the caller's rollback closes the cursor.
    await client.query(`CLOSE ${cursor}`).catch(() => undefined);
  }
}

export class RowChecksum {
  // MD5 preserves the journal's row comparison format.
  private readonly hash = createHash("md5"); // NOSONAR -- journal compatibility
  private count = 0n;

  add(bytes: Uint8Array): void {
    this.hash.update(bytes);
    this.count++;
  }

  finish(): { count: string; checksum: string } {
    return { count: this.count.toString(), checksum: this.hash.digest("hex") };
  }
}

// The old PostgreSQL md5(text) used bytes in the database's encoding.
export const rowChecksumBytes = "convert_to(value, getdatabaseencoding())";

// FETCH buffers its full result in the driver. Bound the number of rows using
// the widest row image in the caller's snapshot, with a fetch of one when a
// single row is wider than the budget.
export async function rowImageFetchSize(
  client: Pick<MigrationSqlClient, "query">,
  sql: string,
  parameters: readonly unknown[],
  rows: number,
  bytes: number,
): Promise<number> {
  const { rows: widths } = await client.query<{ widest: number }>(
    `SELECT COALESCE(max(octet_length(value)), 1) AS widest FROM (${sql}) AS images`,
    parameters,
  );
  const widest = Math.max(1, widths[0]?.widest ?? 1);
  return Math.max(1, Math.min(rows, Math.floor(bytes / widest)));
}

export async function checksumOrderedRows(
  client: Pick<MigrationSqlClient, "query">,
  sql: string,
  parameters: readonly unknown[],
  portionRows: number,
  portionBytes: number,
): Promise<{ count: string; checksum: string }> {
  const digest = new RowChecksum();
  const fetchSize = await rowImageFetchSize(client, sql, parameters, portionRows, portionBytes);
  for await (const { bytes } of readPostgresRows<{ bytes: Uint8Array }>(
    client,
    `SELECT ${rowChecksumBytes} AS bytes FROM (${sql}) AS images ORDER BY value`,
    parameters,
    fetchSize,
  )) {
    digest.add(bytes);
  }
  return digest.finish();
}
