import { SkillplaneApiError } from "$lib/api/client.js";
import { withWorkspaceDatafnReadClient } from "$lib/datafn/client.js";
import { readDatafnPages } from "$lib/datafn/page.js";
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

const recentFirst = ["-updatedAt", "id"];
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

function archiveFilters(
  archive: ContextArchiveFilter = "active",
): Record<string, unknown> {
  if (archive === "active") return { archivedAt: { is_null: true } };
  if (archive === "archived") return { archivedAt: { is_not_null: true } };
  return {};
}

function currentRevision(
  parent: DatafnRecord,
  projection: "currentKnowledge" | "currentRevision",
  pointer: "currentKnowledgeRevisionId" | "currentRevisionId",
  owner: "contextId" | "noteId",
): DatafnRecord | null {
  const revisionId = optionalString(parent, pointer);
  if (revisionId === null) return null;
  const revision = recordValue(parent, projection);
  if (revision.id !== revisionId || revision[owner] !== requiredString(parent, "id")) {
    throw new Error("DataFn could not load the current revision. Try again.");
  }
  return revision;
}

function contextRecord(row: DatafnRecord, workspaceId: string): SkillContext {
  const current = currentRevision(
    row,
    "currentKnowledge",
    "currentKnowledgeRevisionId",
    "contextId",
  );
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

function noteRecord(row: DatafnRecord, revision: DatafnRecord, workspaceId: string) {
  return {
    id: requiredString(row, "id"),
    workspaceId,
    contextId: requiredString(row, "contextId"),
    key: requiredString(row, "noteKey"),
    title: requiredString(row, "title"),
    currentRevisionId: requiredString(revision, "id"),
    currentRevision: requiredNumber(revision, "revision"),
    currentRevisionBaseId: optionalString(revision, "baseRevisionId"),
    currentRevisionCreatedAt: dateString(revision, "createdAt"),
    body: requiredString(revision, "body"),
    bodyDigest: requiredString(revision, "bodyDigest") as `sha256:${string}`,
    learningMetadata: recordValue(revision, "learningMetadata"),
    archivedAt: optionalDateString(row, "archivedAt"),
    createdAt: dateString(row, "createdAt"),
    updatedAt: dateString(row, "updatedAt"),
  };
}

export function listContexts(options: {
  readonly workspaceId: string;
  readonly skillId: string;
  readonly archive?: ContextArchiveFilter;
}): Promise<readonly SkillContext[]> {
  const { workspaceId, skillId, archive } = options;
  return withWorkspaceDatafnReadClient(workspaceId, async (client) => {
    const rows = await readDatafnPages<DatafnRecord>((page) =>
      client.skillContexts.query({
        ...page,
        select: contextFields,
        filters: { skillId, ...archiveFilters(archive) },
        sort: recentFirst,
      }),
    );
    if (!rows.length) {
      const skill = await client.skills.query({
        select: ["id"],
        filters: { id: skillId },
        limit: 1,
      });
      if (!skill.data.length) throw contextNotFound("Skill contexts were not found");
    }
    return rows.map((row) => contextRecord(row, workspaceId));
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
    const revision = currentRevision(
      row,
      "currentKnowledge",
      "currentKnowledgeRevisionId",
      "contextId",
    );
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
    const rows = await readDatafnPages<DatafnRecord>((page) =>
      client.contextKnowledgeRevisions.query({
        ...page,
        filters: { contextId },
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
  const { workspaceId, contextId, archive } = options;
  return withWorkspaceDatafnReadClient(workspaceId, async (client) => {
    const rows = await readDatafnPages<DatafnRecord>((page) =>
      client.contextNotes.query({
        ...page,
        select: ["*", "currentRevisionId", "currentRevision.*"],
        filters: { contextId, ...archiveFilters(archive) },
        sort: recentFirst,
      }),
    );
    const notes = rows.flatMap((row) => {
      const revision = currentRevision(
        row,
        "currentRevision",
        "currentRevisionId",
        "noteId",
      );
      return revision ? [noteRecord(row, revision, workspaceId)] : [];
    });
    if (!notes.length) {
      const context = await client.skillContexts.query({
        select: ["id"],
        filters: { id: contextId },
        limit: 1,
      });
      if (!context.data.length) throw contextNotFound();
    }
    return notes;
  });
}

export function listNoteHistory(
  workspaceId: string,
  noteId: string,
): Promise<readonly ContextNoteRevision[]> {
  return withWorkspaceDatafnReadClient(workspaceId, async (client) => {
    const rows = await readDatafnPages<DatafnRecord>((page) =>
      client.contextNoteRevisions.query({
        ...page,
        filters: { noteId },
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
