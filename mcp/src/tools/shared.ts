import type { ApiServices } from "@skillplane/api";
import {
  BundlePathError,
  BundleValidationError,
  StorageError,
} from "@skillplane/storage";
import {
  DomainError,
  type MutationAuditContext,
  type Principal,
  type WorkspaceRole,
} from "@skillplane/domain";
import {
  MCP_ERROR_CODES,
  McpToolError,
  type CallerDeclaration,
  type McpErrorCode,
} from "@skillplane/mcp-schema";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import type { PostHog } from "@posthog/mcp";
import { captureSkillRetrieved } from "../analytics.js";
import type { McpIdentity } from "../auth.js";
import {
  emitMcpOperationalEvent,
  persistMcpAudit,
  persistMcpAuditBatch,
  type McpAuditWriter,
} from "../audit.js";
import type { McpCursorCodec } from "../pagination.js";

export interface McpToolRuntime {
  readonly services: ApiServices;
  readonly identity: McpIdentity;
  readonly audit: McpAuditWriter;
  readonly posthog?: Pick<PostHog, "capture">;
  readonly cursors: McpCursorCodec;
  readonly downloadSecret: string;
  readonly origin: string;
  readonly fencingEpoch: number;
  readonly now: () => Date;
  /** Protocol request correlation that the response returns in x-skillplane-request-id. */
  readonly requestId?: string;
}

export interface ToolAuditScope {
  workspaceId?: string;
  resourceType?: "workspace" | "skill" | "skill_version" | "context";
  resourceId?: string;
  skillId?: string;
  versionId?: string;
  versionDigest?: string;
  contextId?: string;
}

export interface ToolExecution {
  readonly requestId: string;
  readonly scope: ToolAuditScope;
  setScope(values: ToolAuditScope): void;
}

export interface ToolSuccess<T extends object> {
  readonly output: T;
  readonly auditScopes?: readonly ToolAuditScope[];
  readonly allowEmptyAuditScopes?: boolean;
  /** False keeps a successful read out of public agent-use metrics. */
  readonly countMetric?: boolean;
}

export function mutationAuditContext(
  runtime: McpToolRuntime,
  caller: CallerDeclaration,
): MutationAuditContext {
  return {
    channel: "mcp",
    credential: {
      kind: runtime.identity.credentialKind,
      id: runtime.identity.credentialId,
      ...(runtime.identity.kind === "oauth"
        ? { clientId: runtime.identity.clientId }
        : {}),
    },
    caller,
  };
}

function safeCode(value: string): value is McpErrorCode {
  return (MCP_ERROR_CODES as readonly string[]).includes(value);
}

function safeDetails(
  details: Readonly<Record<string, unknown>> | undefined,
): Readonly<Record<string, string | number | boolean | null>> | undefined {
  if (!details) return undefined;
  const result: Record<string, string | number | boolean | null> = {};
  for (const [key, value] of Object.entries(details).slice(0, 20)) {
    if (value === null || typeof value === "number" || typeof value === "boolean") {
      result[key.slice(0, 120)] = value;
    } else if (typeof value === "string") {
      result[key.slice(0, 120)] = value.slice(0, 500);
    }
  }
  return Object.keys(result).length > 0 ? result : undefined;
}

export function mapMcpToolError(error: unknown): McpToolError {
  if (error instanceof McpToolError) return error;
  if (error instanceof DomainError) {
    const details = safeDetails(error.details);
    const code: McpErrorCode = safeCode(error.code)
      ? error.code
      : error.status === 404
        ? "NOT_FOUND"
        : error.status === 403
          ? "WORKSPACE_FORBIDDEN"
          : error.status >= 500
            ? "DATABASE_UNAVAILABLE"
            : "VALIDATION_FAILED";
    return new McpToolError(code, error.message, {
      status:
        error.status === 429
          ? 429
          : error.status === 502 || error.status === 503
            ? 503
            : error.status,
      retryable: error.status >= 500,
      ...(details ? { details } : {}),
    });
  }
  if (error instanceof StorageError) {
    const code =
      error.code === "R2_OBJECT_MISMATCH" ? "R2_OBJECT_MISMATCH" : "R2_READ_FAILED";
    return new McpToolError(code, "The requested skill content is unavailable", {
      status: 503,
      retryable: true,
    });
  }
  if (error instanceof BundlePathError) {
    return new McpToolError(
      "SKILL_PATH_INVALID",
      "The requested asset path is invalid",
    );
  }
  if (error instanceof BundleValidationError) {
    return new McpToolError(
      error.code === "SKILL_PATH_INVALID" ? "SKILL_PATH_INVALID" : "R2_OBJECT_MISMATCH",
      "The stored skill bundle is invalid",
      { status: 503, retryable: true },
    );
  }
  if (error instanceof Error) {
    if (error.message === "WORKSPACE_FORBIDDEN") {
      return new McpToolError(
        "WORKSPACE_FORBIDDEN",
        "The workspace resource was not found",
        { status: 403 },
      );
    }
    if (error.message === "SKILL_FILE_NOT_FOUND") {
      return new McpToolError(
        "SKILL_FILE_NOT_FOUND",
        "The requested skill asset was not found",
        { status: 404 },
      );
    }
  }
  return new McpToolError("INTERNAL_ERROR", "The MCP request could not be completed", {
    status: 500,
    retryable: true,
  });
}

function result(output: object): CallToolResult {
  return {
    content: [{ type: "text", text: JSON.stringify(output) }],
    structuredContent: output as Record<string, unknown>,
  };
}

function errorResult(error: McpToolError, requestId: string): CallToolResult {
  const body = {
    ok: false,
    error: {
      code: error.code,
      message: error.message,
      retryable: error.retryable,
      requestId,
      ...(error.details ? { details: error.details } : {}),
    },
  };
  return {
    content: [{ type: "text", text: JSON.stringify(body) }],
    isError: true,
  };
}

/**
 * Refuses a workspace tool on a deployment that holds only control-plane data.
 * A gateway serves such a call locally only when its arguments name no
 * workspace, so validation normally rejects it before this point. The refusal
 * runs outside the execution wrappers, so it logs its own redacted operational
 * event under the protocol request's correlation ID.
 */
export function workspaceRouteRequiredResult(
  runtime: McpToolRuntime,
  tool: string,
): CallToolResult {
  const requestId = runtime.requestId ?? `mcp:${crypto.randomUUID()}`;
  const error = new McpToolError(
    "VALIDATION_FAILED",
    "The MCP tool call does not identify one workspace",
  );
  emitMcpOperationalEvent({
    requestId,
    tool,
    outcome: "error",
    errorCode: error.code,
    actorType: runtime.identity.actorType,
    actorId: runtime.identity.actorId,
    latencyMs: 0,
  });
  return errorResult(error, requestId);
}

export async function executeReadTool<T extends object>(
  runtime: McpToolRuntime,
  tool: string,
  caller: CallerDeclaration,
  operation: (execution: ToolExecution) => Promise<ToolSuccess<T>>,
): Promise<CallToolResult> {
  const requestId = `mcp:${crypto.randomUUID()}`;
  const startedAt = performance.now();
  const scope: ToolAuditScope = {};
  const execution: ToolExecution = {
    requestId,
    scope,
    setScope(values) {
      Object.assign(scope, values);
    },
  };
  try {
    const success = await operation(execution);
    const auditScopes = success.auditScopes ?? (scope.workspaceId ? [scope] : []);
    if (
      (auditScopes.length === 0 && !success.allowEmptyAuditScopes) ||
      auditScopes.some((item) => !item.workspaceId)
    ) {
      throw new McpToolError(
        "INTERNAL_ERROR",
        "The MCP request could not be attributed",
        { status: 500, retryable: true },
      );
    }
    const latencyMs = Math.max(0, performance.now() - startedAt);
    const auditEvents = auditScopes.map((auditScope) => {
      const workspaceId = auditScope.workspaceId;
      if (!workspaceId) {
        throw new McpToolError(
          "INTERNAL_ERROR",
          "The MCP request could not be attributed",
          { status: 500, retryable: true },
        );
      }
      return {
        workspaceId,
        requestId,
        tool,
        outcome: "success" as const,
        identity: runtime.identity,
        caller,
        fencingEpoch: runtime.fencingEpoch,
        ...(auditScope.resourceType ? { resourceType: auditScope.resourceType } : {}),
        ...(auditScope.resourceId ? { resourceId: auditScope.resourceId } : {}),
        ...(auditScope.skillId ? { skillId: auditScope.skillId } : {}),
        ...(auditScope.versionId ? { versionId: auditScope.versionId } : {}),
        ...(auditScope.versionDigest
          ? { versionDigest: auditScope.versionDigest }
          : {}),
        ...(auditScope.contextId ? { contextId: auditScope.contextId } : {}),
        ...(success.countMetric === false ? { countMetric: false } : {}),
        latencyMs,
      };
    });
    if (auditEvents.length === 1 && auditEvents[0]) {
      await persistMcpAudit(runtime.audit, auditEvents[0]);
    } else if (auditEvents.length > 1) {
      await persistMcpAuditBatch(runtime.audit, auditEvents);
    }
    emitMcpOperationalEvent({
      requestId,
      tool,
      outcome: "success",
      actorType: runtime.identity.actorType,
      actorId: runtime.identity.actorId,
      ...(scope.resourceId ? { resourceId: scope.resourceId } : {}),
      latencyMs,
    });
    const response = result(success.output);
    const auditEvent = auditEvents[0];
    if (runtime.posthog && auditEvents.length === 1 && auditEvent) {
      captureSkillRetrieved(runtime.posthog, auditEvent);
    }
    return response;
  } catch (caught) {
    const error = mapMcpToolError(caught);
    const latencyMs = Math.max(0, performance.now() - startedAt);
    const outcome =
      error.status === 401 || error.status === 403 || error.status === 404
        ? "denied"
        : "error";
    if (scope.workspaceId && error.code !== "AUDIT_WRITE_FAILED") {
      try {
        await persistMcpAudit(runtime.audit, {
          workspaceId: scope.workspaceId,
          requestId,
          tool,
          outcome,
          identity: runtime.identity,
          caller,
          fencingEpoch: runtime.fencingEpoch,
          ...(scope.resourceType ? { resourceType: scope.resourceType } : {}),
          ...(scope.resourceId ? { resourceId: scope.resourceId } : {}),
          ...(scope.skillId ? { skillId: scope.skillId } : {}),
          ...(scope.versionId ? { versionId: scope.versionId } : {}),
          ...(scope.versionDigest ? { versionDigest: scope.versionDigest } : {}),
          ...(scope.contextId ? { contextId: scope.contextId } : {}),
          errorCode: error.code,
          latencyMs,
        });
      } catch (auditError) {
        const failedAudit = mapMcpToolError(auditError);
        emitMcpOperationalEvent({
          requestId,
          tool,
          outcome: "error",
          errorCode: failedAudit.code,
          actorType: runtime.identity.actorType,
          actorId: runtime.identity.actorId,
          latencyMs,
        });
        return errorResult(failedAudit, requestId);
      }
    }
    emitMcpOperationalEvent({
      requestId,
      tool,
      outcome,
      errorCode: error.code,
      actorType: runtime.identity.actorType,
      actorId: runtime.identity.actorId,
      ...(scope.resourceId ? { resourceId: scope.resourceId } : {}),
      latencyMs,
    });
    return errorResult(error, requestId);
  }
}

export async function executeMutationTool<T extends object>(
  runtime: McpToolRuntime,
  tool: string,
  caller: CallerDeclaration,
  operation: (execution: ToolExecution) => Promise<ToolSuccess<T>>,
): Promise<CallToolResult> {
  const requestId = `mcp:${crypto.randomUUID()}`;
  const startedAt = performance.now();
  const scope: ToolAuditScope = {};
  const execution: ToolExecution = {
    requestId,
    scope,
    setScope(values) {
      Object.assign(scope, values);
    },
  };
  try {
    const success = await operation(execution);
    if (!scope.workspaceId) {
      throw new McpToolError(
        "INTERNAL_ERROR",
        "The MCP request could not be attributed",
        { status: 500, retryable: true },
      );
    }
    const latencyMs = Math.max(0, performance.now() - startedAt);
    emitMcpOperationalEvent({
      requestId,
      tool,
      outcome: "success",
      actorType: runtime.identity.actorType,
      actorId: runtime.identity.actorId,
      ...(scope.resourceId ? { resourceId: scope.resourceId } : {}),
      latencyMs,
    });
    return result(success.output);
  } catch (caught) {
    const error = mapMcpToolError(caught);
    const latencyMs = Math.max(0, performance.now() - startedAt);
    const outcome =
      error.status === 401 || error.status === 403 || error.status === 404
        ? "denied"
        : "error";
    if (scope.workspaceId && error.code !== "AUDIT_WRITE_FAILED") {
      try {
        await persistMcpAudit(runtime.audit, {
          workspaceId: scope.workspaceId,
          requestId,
          tool,
          outcome,
          identity: runtime.identity,
          caller,
          fencingEpoch: runtime.fencingEpoch,
          ...(scope.resourceType ? { resourceType: scope.resourceType } : {}),
          ...(scope.resourceId ? { resourceId: scope.resourceId } : {}),
          ...(scope.skillId ? { skillId: scope.skillId } : {}),
          ...(scope.versionId ? { versionId: scope.versionId } : {}),
          ...(scope.versionDigest ? { versionDigest: scope.versionDigest } : {}),
          ...(scope.contextId ? { contextId: scope.contextId } : {}),
          errorCode: error.code,
          latencyMs,
          countMetric: false,
        });
      } catch (auditError) {
        const failedAudit = mapMcpToolError(auditError);
        emitMcpOperationalEvent({
          requestId,
          tool,
          outcome: "error",
          errorCode: failedAudit.code,
          actorType: runtime.identity.actorType,
          actorId: runtime.identity.actorId,
          latencyMs,
        });
        return errorResult(failedAudit, requestId);
      }
    }
    emitMcpOperationalEvent({
      requestId,
      tool,
      outcome,
      errorCode: error.code,
      actorType: runtime.identity.actorType,
      actorId: runtime.identity.actorId,
      ...(scope.resourceId ? { resourceId: scope.resourceId } : {}),
      latencyMs,
    });
    return errorResult(error, requestId);
  }
}

export function roleCanReadCandidates(
  role: WorkspaceRole,
  principal: Principal,
): boolean {
  if (role === "viewer") return false;
  return principal.kind === "user" || principal.scopes.includes("skills:amend");
}

/** Outputs report kind only for non-skill artifacts; see reportedSkillKindSchema. */
export function reportedKind(kind: "skill" | "instructions"): {
  readonly kind?: "instructions";
} {
  return kind === "instructions" ? { kind } : {};
}
