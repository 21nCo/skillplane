import type { DatabaseClient } from "@skillplane/db";
import { readAnalytics } from "@skillplane/observability";
import type { FindManyParams } from "@superfunctions/db";

export const analyticsSnapshotResource = "analyticsSnapshots";
const snapshotQueryFields = new Set([
  "resource",
  "version",
  "select",
  "filters",
  "limit",
]);

export function isAnalyticsSnapshotQuery(payload: unknown): boolean {
  const query: unknown =
    Array.isArray(payload) && payload.length === 1 ? payload[0] : payload;
  return Boolean(
    query &&
    typeof query === "object" &&
    !Array.isArray(query) &&
    Object.keys(query).every((field) => snapshotQueryFields.has(field)),
  );
}

function exactFilter(
  where: FindManyParams["where"],
  field: string,
): string | undefined {
  const filter = where.find(
    (clause) => clause.field === field && clause.operator === "eq",
  );
  return typeof filter?.value === "string" ? filter.value : undefined;
}

function dayTimestamp(value: string): number {
  return /^\d{4}-\d{2}-\d{2}$/u.test(value)
    ? Date.parse(`${value}T00:00:00.000Z`)
    : NaN;
}

/**
 * Serve the existing analytics projection as a DataFn record. Its SQL groups
 * dimensions, ranks the top 50, and computes totals before sending any data.
 */
export async function readAnalyticsSnapshot(
  pool: DatabaseClient["pool"],
  params: FindManyParams,
) {
  const workspaceId = params.namespace;
  const suppliedWorkspace = exactFilter(params.where, "workspaceId");
  const from = exactFilter(params.where, "from");
  const to = exactFilter(params.where, "to");
  const skillId = exactFilter(params.where, "skillId");
  if (
    !workspaceId ||
    suppliedWorkspace !== workspaceId ||
    !from ||
    !to ||
    skillId === undefined ||
    params.where.length !== 4 ||
    params.where.some((filter) => filter.connector === "OR")
  ) {
    return [];
  }
  const start = dayTimestamp(from);
  const end = dayTimestamp(to);
  if (
    !Number.isFinite(start) ||
    !Number.isFinite(end) ||
    end < start ||
    end - start > 366 * 86_400_000
  ) {
    return [];
  }
  const snapshot = await readAnalytics(pool, { workspaceId, skillId, from, to });
  return [{ id: "snapshot", skillId, from, to, snapshot }];
}
