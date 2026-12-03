import { SkillplaneApiError } from "$lib/api/client.js";
import { withWorkspaceDatafnReadClient } from "$lib/datafn/client.js";
import { readRevisionPages } from "$lib/datafn/page.js";
import {
  dateString,
  optionalDateString,
  optionalString,
  recordValue,
  requiredString,
  type DatafnRecord,
} from "$lib/datafn/records.js";
import type {
  ContextArchiveFilter,
  ContextKnowledgeRevision,
  ContextNote,
  ContextNoteRevision,
  ContextType,
  SkillContext,
} from "./types.js";

const newestRevisionFirst = ["-revision", "id"];
const contextFields = [
  "*",
  "currentKnowledgeRevisionId",
  "currentKnowledge.id",
  "currentKnowledge.contextId",
  "currentKnowledge.revision",
];

function contextNotFound(message = "Context was not found"): SkillplaneApiError {
  return new SkillplaneApiError(404, {
    code: "CONTEXT_NOT_FOUND",
    message,
    requestId: "",
  });
}

function requiredNumber(row: DatafnRecord, field: string): number {
  const value = row[field];
  if (typeof value !== "number") {
    throw new Error(`DataFn returned an invalid ${field} field`);
  }
  return value;
}

function currentKnowledge(row: DatafnRecord): DatafnRecord | null {
  const revisionId = optionalString(row, "currentKnowledgeRevisionId");
  if (revisionId === null) return null;
  const revision = recordValue(row, "currentKnowledge");
  if (revision.id !== revisionId || revision.contextId !== requiredString(row, "id")) {
    throw new Error("DataFn could not load the current revision. Try again.");
  }
  return revision;
}

function inventoryItems(
  rows: readonly DatafnRecord[],
  missing: string,
): readonly unknown[] {
  const row = rows.at(0);
  if (!row) throw contextNotFound(missing);
  if (!Array.isArray(row.items))
    throw new Error("DataFn returned an invalid inventory");
  return row.items;
}

function contextRecord(row: DatafnRecord, workspaceId: string): SkillContext {
  const current = currentKnowledge(row);
  return {
    id: requiredString(row, "id"),
    workspaceId,
    skillId: requiredString(row, "skillId"),
    slug: requiredString(row, "slug"),
    name: requiredString(row, "name"),
    type: requiredString(row, "contextType") as ContextType,
    externalReference: optionalString(row, "externalReference"),
    description: requiredString(row, "description"),
    metadata: recordValue(row, "metadata"),
    currentKnowledgeRevisionId: optionalString(row, "currentKnowledgeRevisionId"),
    currentKnowledgeRevision: current ? requiredNumber(current, "revision") : null,
    archivedAt: optionalDateString(row, "archivedAt"),
    createdAt: dateString(row, "createdAt"),
    updatedAt: dateString(row, "updatedAt"),
  };
}

function revisionFields(row: DatafnRecord, workspaceId: string) {
  return {
    id: requiredString(row, "id"),
    workspaceId,
    revision: requiredNumber(row, "revision"),
    baseRevisionId: optionalString(row, "baseRevisionId"),
    bodyDigest: requiredString(row, "bodyDigest") as `sha256:${string}`,
    learningMetadata: recordValue(row, "learningMetadata"),
    createdByActorType: requiredString(
      row,
      "createdByActorType",
    ) as ContextKnowledgeRevision["createdByActorType"],
    createdByActorId: requiredString(row, "createdByActorId"),
    createdByAgent: optionalString(row, "createdByAgent"),
    createdByModel: optionalString(row, "createdByModel"),
    createdForUserId: optionalString(row, "createdForUserId"),
    createdAt: dateString(row, "createdAt"),
  };
}

function knowledgeRecord(
  row: DatafnRecord,
  workspaceId: string,
): ContextKnowledgeRevision {
  return {
    ...revisionFields(row, workspaceId),
    contextId: requiredString(row, "contextId"),
    body: requiredString(row, "knowledge"),
  };
}

export function listContexts(options: {
  readonly workspaceId: string;
  readonly skillId: string;
  readonly archive?: ContextArchiveFilter;
}): Promise<readonly SkillContext[]> {
  const { workspaceId, skillId, archive = "active" } = options;
  return withWorkspaceDatafnReadClient(workspaceId, async (client) => {
    const result = await client.contextInventories.query({
      select: ["items"],
      filters: { parentId: skillId, archive },
      limit: 1,
    });
    return inventoryItems(
      result.data,
      "Skill contexts were not found",
    ) as readonly SkillContext[];
  });
}

export async function getContextBySlug(options: {
  readonly workspaceId: string;
  readonly skillId: string;
  readonly contextSlug: string;
}): Promise<SkillContext> {
  const { workspaceId, skillId } = options;
  const slug = options.contextSlug.trim();
  if (slug.length > 120 || !/^[a-z0-9]+(?:-[a-z0-9]+)*$/u.test(slug)) {
    throw new SkillplaneApiError(400, {
      code: "VALIDATION_FAILED",
      message: "Context slug must use lowercase letters, numbers, and single hyphens",
      details: { field: "slug" },
      requestId: "",
    });
  }
  return withWorkspaceDatafnReadClient(workspaceId, async (client) => {
    const result = await client.skillContexts.query({
      select: contextFields,
      filters: { skillId, slug },
      limit: 1,
    });
    const row = result.data.at(0);
    if (!row) throw contextNotFound();
    return contextRecord(row, workspaceId);
  });
}

export function getContextKnowledge(
  workspaceId: string,
  contextId: string,
): Promise<ContextKnowledgeRevision> {
  return withWorkspaceDatafnReadClient(workspaceId, async (client) => {
    const result = await client.skillContexts.query({
      select: ["id", "currentKnowledgeRevisionId", "currentKnowledge.*"],
      filters: { id: contextId },
      limit: 1,
    });
    const row = result.data.at(0);
    if (!row) throw contextNotFound("Context knowledge was not found");
    const revision = currentKnowledge(row);
    if (!revision) {
      throw contextNotFound("Context knowledge was not found");
    }
    return knowledgeRecord(revision, workspaceId);
  });
}

export function listKnowledgeHistory(
  workspaceId: string,
  contextId: string,
): Promise<readonly ContextKnowledgeRevision[]> {
  return withWorkspaceDatafnReadClient(workspaceId, async (client) => {
    const rows = await readRevisionPages((page) =>
      client.contextKnowledgeRevisions.query({
        ...page,
        filters: { ...page.filters, contextId },
        sort: newestRevisionFirst,
      }),
    );
    if (!rows.length) throw contextNotFound("Context knowledge was not found");
    return rows.map((row) => knowledgeRecord(row, workspaceId));
  });
}

export function listContextNotes(options: {
  readonly workspaceId: string;
  readonly contextId: string;
  readonly archive?: ContextArchiveFilter;
}): Promise<readonly ContextNote[]> {
  const { workspaceId, contextId, archive = "active" } = options;
  return withWorkspaceDatafnReadClient(workspaceId, async (client) => {
    const result = await client.contextNoteInventories.query({
      select: ["items"],
      filters: { parentId: contextId, archive },
      limit: 1,
    });
    return inventoryItems(
      result.data,
      "Context was not found",
    ) as readonly ContextNote[];
  });
}

export function listNoteHistory(
  workspaceId: string,
  noteId: string,
): Promise<readonly ContextNoteRevision[]> {
  return withWorkspaceDatafnReadClient(workspaceId, async (client) => {
    const rows = await readRevisionPages((page) =>
      client.contextNoteRevisions.query({
        ...page,
        filters: { ...page.filters, noteId },
        sort: newestRevisionFirst,
      }),
    );
    if (!rows.length) {
      throw new SkillplaneApiError(404, {
        code: "NOTE_NOT_FOUND",
        message: "Context note was not found",
        requestId: "",
      });
    }
    return rows.map((row) => ({
      ...revisionFields(row, workspaceId),
      noteId: requiredString(row, "noteId"),
      title: requiredString(row, "title"),
      body: requiredString(row, "body"),
    }));
  });
}
