import type { SkillplaneDatafnClient } from "@skillplane/datafn/client";

type Query = Parameters<SkillplaneDatafnClient["skills"]["query"]>[0];
type Cursor = NonNullable<Query["cursor"]>;

export async function readDatafnPages<Row>(
  read: (page: Pick<Query, "cursor" | "limit">) => Promise<{
    readonly data: readonly Row[];
    readonly nextCursor?: unknown;
  }>,
): Promise<Row[]> {
  const rows: Row[] = [];
  let cursor: Cursor | undefined;
  for (;;) {
    const result = await read({ limit: 100, ...(cursor ? { cursor } : {}) });
    rows.push(...result.data);
    if (result.nextCursor == null) return rows;
    const boundary = result.nextCursor;
    // DataFn's wire response contains the last row's sort keys.
    if (
      typeof boundary !== "object" ||
      Array.isArray(boundary) ||
      JSON.stringify(boundary) === JSON.stringify(cursor?.after)
    ) {
      throw new Error("DataFn returned an invalid page cursor");
    }
    cursor = { after: boundary as Record<string, unknown> };
  }
}
