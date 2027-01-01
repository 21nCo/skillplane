import { createHash } from "node:crypto";
import type { MigrationSqlClient } from "./concrete-migration.js";

export const checksumPortionRows = Number.MAX_SAFE_INTEGER;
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

  add(bytes: Uint8Array, count = "1"): void {
    this.hash.update(bytes);
    this.count += BigInt(count);
  }

  finish(): { count: string; checksum: string } {
    return { count: this.count.toString(), checksum: this.hash.digest("hex") };
  }
}

// Each FETCH carries one page. Rows lying wholly in one byte interval share
// that page. A row crossing an interval boundary has its own page, even if it
// crosses several intervals. Keep all ordering under PostgreSQL's collation.
export function readRowImagePortions<Row extends Record<string, unknown>>(
  client: Pick<MigrationSqlClient, "query">,
  sql: string,
  parameters: readonly unknown[],
  { rows, bytes }: { rows: number; bytes: number },
  format: "json" | "checksum",
  grouped = false,
): AsyncGenerator<Row> {
  if (![rows, bytes].every((limit) => Number.isSafeInteger(limit) && limit > 0)) {
    throw new RangeError("PostgreSQL row image limits must be positive integers");
  }
  const width = format === "json"
    ? "GREATEST(octet_length(value), octet_length(convert_to(value, 'UTF8')))"
    : "octet_length(value)";
  const rank = grouped ? "rank" : "1::bigint AS rank";
  // md5(text) in the original journal hashed bytes in the database's encoding.
  const aggregate = format === "json"
    ? "'[' || string_agg(value, ',' ORDER BY position) || ']' AS json"
    : "convert_to(string_agg(value, '' ORDER BY position), getdatabaseencoding()) AS bytes";
  return readPostgresRows<Row>(client, `
    WITH sized AS (
      SELECT value, ${rank}, GREATEST(1, ${width}) AS width FROM (${sql}) AS images
    ), ordered AS (
      SELECT *, row_number() OVER row_order AS position,
                sum(width) OVER row_order AS last_byte
        FROM sized
      WINDOW row_order AS (PARTITION BY rank ORDER BY value ROWS UNBOUNDED PRECEDING)
    ), pages AS (
      SELECT *, (position - 1) / ${String(rows)}::bigint AS row_group,
                (last_byte - width) / ${String(bytes)}::bigint AS byte_group
        FROM ordered
    )
    SELECT rank, count(*)::text AS count, ${aggregate}
      FROM pages
     GROUP BY rank, row_group, byte_group,
              CASE WHEN (last_byte - 1) / ${String(bytes)}::bigint <> byte_group THEN position ELSE 0 END
     ORDER BY rank, row_group, byte_group, min(position)`, parameters, 1);
}

export async function checksumOrderedRows(
  client: Pick<MigrationSqlClient, "query">,
  sql: string,
  parameters: readonly unknown[],
  portionRows: number,
  portionBytes: number,
): Promise<{ count: string; checksum: string }> {
  const digest = new RowChecksum();
  for await (const { bytes, count } of readRowImagePortions<{ bytes: Uint8Array; count: string }>(
    client,
    sql,
    parameters,
    { rows: portionRows, bytes: portionBytes },
    "checksum",
  )) {
    digest.add(bytes, count);
  }
  return digest.finish();
}
