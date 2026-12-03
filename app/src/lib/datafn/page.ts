const pageSize = 100;

export async function readDatafnPages<Row>(
  read: (page: { limit: number; offset: number }) => Promise<{
    readonly data: readonly Row[];
    readonly nextCursor?: unknown;
  }>,
): Promise<Row[]> {
  const rows: Row[] = [];
  for (;;) {
    // Keep ordering in Postgres. DataFn's Date cursors round away sub-millisecond
    // precision, while the existing inventory order uses the full timestamp.
    const result = await read({ limit: pageSize, offset: rows.length });
    rows.push(...result.data);
    if (result.nextCursor == null) return rows;
    if (result.data.length !== pageSize) {
      throw new Error("DataFn returned an incomplete page");
    }
  }
}
