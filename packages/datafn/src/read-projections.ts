import type { DatabaseClient } from "@skillplane/db";
import {
  DomainError,
  readContextKnowledgeHistory,
  readContextNoteHistory,
  readContextNotes,
  readSkillContexts,
  type WorkspaceAction,
} from "@skillplane/domain";
import { readAnalytics } from "@skillplane/observability";
import type { FindManyParams } from "@superfunctions/db";

export const projectionActions = new Map<string, WorkspaceAction>([
  ["analyticsSnapshots", "analytics:read"],
  ["contextInventories", "contexts:read"],
  ["contextNoteInventories", "contexts:read"],
  ["contextKnowledgeHistories", "contexts:read"],
  ["contextNoteHistories", "contexts:read"],
]);
const projectionQueryFields = new Set([
  "resource",
  "version",
  "select",
  "filters",
  "limit",
]);

export function isProjectionQuery(payload: unknown): boolean {
  const query: unknown =
    Array.isArray(payload) && payload.length === 1 ? payload[0] : payload;
  return Boolean(
    query &&
    typeof query === "object" &&
    !Array.isArray(query) &&
    Object.keys(query).every((field) => projectionQueryFields.has(field)),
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
  if (!/^(?!0000)\d{4}-\d{2}-\d{2}$/u.test(value)) return NaN;
  const day = new Date(`${value}T00:00:00.000Z`);
  const timestamp = day.getTime();
  return Number.isFinite(timestamp) && day.toISOString().slice(0, 10) === value
    ? timestamp
    : NaN;
}

async function readAnalyticsProjection(
  pool: DatabaseClient["pool"],
  workspaceId: string,
  where: FindManyParams["where"],
) {
  const from = exactFilter(where, "from");
  const to = exactFilter(where, "to");
  const skillId = exactFilter(where, "skillId");
  if (!from || !to || skillId === undefined || where.length !== 4) return [];
  const start = dayTimestamp(from);
  const end = dayTimestamp(to);
  if (
    !Number.isFinite(start) ||
    !Number.isFinite(end) ||
    end < start ||
    end - start > 366 * 86_400_000
  )
    return [];
  const snapshot = await readAnalytics(pool, { workspaceId, skillId, from, to });
  return [{ id: "snapshot", skillId, from, to, snapshot }];
}

export async function readProjection(
  pool: DatabaseClient["pool"],
  params: FindManyParams,
) {
  const workspaceId = params.namespace;
  if (
    !workspaceId ||
    exactFilter(params.where, "workspaceId") !== workspaceId ||
    params.where.some((filter) => filter.connector === "OR")
  )
    return [];
  if (params.model === "analyticsSnapshots") {
    return readAnalyticsProjection(pool, workspaceId, params.where);
  }

  const parentId = exactFilter(params.where, "parentId");
  if (!parentId) return [];
  const archive = exactFilter(params.where, "archive");
  try {
    if (
      params.model === "contextKnowledgeHistories" ||
      params.model === "contextNoteHistories"
    ) {
      if (params.where.length !== 2) return [];
      const items =
        params.model === "contextKnowledgeHistories"
          ? await readContextKnowledgeHistory(pool, workspaceId, parentId, true)
          : await readContextNoteHistory(pool, workspaceId, parentId, true);
      return [{ id: parentId, parentId, items }];
    }
    if (
      params.where.length !== 3 ||
      (archive !== "active" && archive !== "archived" && archive !== "all")
    )
      return [];

    // Each mutable inventory has one database snapshot, including archived
    // rows and the current revisions joined by the existing domain reader.
    const items =
      params.model === "contextInventories"
        ? await readSkillContexts(pool, workspaceId, parentId, archive)
        : await readContextNotes(pool, workspaceId, parentId, archive, true);
    return [{ id: parentId, parentId, archive, items }];
  } catch (error) {
    if (
      error instanceof DomainError &&
      (error.code === "CONTEXT_NOT_FOUND" || error.code === "NOTE_NOT_FOUND")
    )
      return [];
    throw error;
  }
}
