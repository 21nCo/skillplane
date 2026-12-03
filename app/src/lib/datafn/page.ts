import type { DatafnRecord } from "./records.js";

export async function readRevisionPages(
  read: (page: { limit: number; filters: { revision?: { lt: number } } }) => Promise<{
    readonly data: readonly DatafnRecord[];
    readonly nextCursor?: unknown;
  }>,
): Promise<DatafnRecord[]> {
  const rows: DatafnRecord[] = [];
  let beforeRevision: number | undefined;
  for (;;) {
    // The revision number is unique within its parent. An ordinary filter
    // lets Postgres apply the boundary and limit in the same read.
    const result = await read({
      limit: 100,
      filters: beforeRevision === undefined ? {} : { revision: { lt: beforeRevision } },
    });
    rows.push(...result.data);
    if (result.nextCursor == null) return rows;
    const boundary = result.data.at(-1)?.revision;
    if (
      typeof boundary !== "number" ||
      !Number.isSafeInteger(boundary) ||
      (beforeRevision !== undefined && boundary >= beforeRevision)
    ) {
      throw new Error("DataFn returned an invalid revision boundary");
    }
    beforeRevision = boundary;
  }
}
