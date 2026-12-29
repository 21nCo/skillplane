import type { McpFnJsonSchema, McpFnSchemaIssue } from "@mcpfn/core";
import type { z } from "zod";
import {
  collectAmendmentOperations,
  collectLearningMetadata,
  DomainError,
  encodeValidationFaults,
  ValidationFaults,
} from "@skillplane/domain";

export const INVALID_ARGUMENTS_CODE = "MCPFN_INVALID_ARGUMENTS";

const ADDITIONAL_PROPERTIES = "/additionalProperties";

function pointerSegment(name: string): string {
  return name.replaceAll("~", "~0").replaceAll("/", "~1");
}

function childInstancePath(parent: string, name: string): string {
  return `${parent === "/" ? "" : parent}/${pointerSegment(name)}`;
}

function atOrBeneath(path: string, parent: string): boolean {
  return parent === "/" || path === parent || path.startsWith(`${parent}/`);
}

/**
 * The message is rebuilt from structural fields only. Validator messages are
 * engine-specific and the Workers engine quotes argument values in them.
 */
function structuralMessage(issue: McpFnSchemaIssue): string {
  if (issue.keyword === "required" && issue.missingProperty !== undefined) {
    return `must have required property "${issue.missingProperty}"`;
  }
  if (
    issue.keyword === "additionalProperties" &&
    issue.rejectedProperty !== undefined
  ) {
    return `must not have unknown property "${issue.rejectedProperty}"`;
  }
  return `must satisfy the ${issue.keyword} constraint at ${issue.schemaPath}`;
}

/**
 * McpFn treats an empty property name as absent. Both engines name every
 * property an `additionalProperties` schema rejects, so a rejection without a
 * name rejected the property named "".
 */
function restoreEmptyPropertyName(issue: McpFnSchemaIssue): McpFnSchemaIssue {
  return issue.keyword === "additionalProperties" &&
    issue.rejectedProperty === undefined &&
    issue.schemaPath.endsWith(ADDITIONAL_PROPERTIES)
    ? { ...issue, rejectedProperty: "" }
    : issue;
}

const COMBINATOR_BRANCH = /^(.*\/(?:anyOf|oneOf))\/\d+\/additionalProperties$/u;

function schemaAt(schema: unknown, pointer: string): unknown {
  for (const segment of pointer.split("/").slice(1)) {
    const key = segment.replaceAll("~1", "/").replaceAll("~0", "~");
    if (typeof schema !== "object" || schema === null || !Object.hasOwn(schema, key)) {
      return undefined;
    }
    schema = (schema as Record<string, unknown>)[key];
  }
  return schema;
}

function declaresProperty(schema: unknown, property: string): boolean {
  return (
    isJsonObject(schema) &&
    isJsonObject(schema.properties) &&
    Object.hasOwn(schema.properties, property)
  );
}

/** An engine may stop at another failure before it checks unknown properties. */
function rejectedPropertyIsDeclared(
  issue: McpFnSchemaIssue,
  schema: McpFnJsonSchema | undefined,
): boolean {
  const property = issue.rejectedProperty;
  if (
    !schema ||
    issue.keyword !== "additionalProperties" ||
    property === undefined ||
    !issue.schemaPath.endsWith(ADDITIONAL_PROPERTIES)
  ) {
    return false;
  }
  const parent = issue.schemaPath.slice(0, -ADDITIONAL_PROPERTIES.length);
  if (declaresProperty(schemaAt(schema, parent), property)) return true;
  const group = COMBINATOR_BRANCH.exec(issue.schemaPath)?.[1];
  const branches = group === undefined ? undefined : schemaAt(schema, group);
  return (
    Array.isArray(branches) &&
    branches.some((branch) => declaresProperty(branch, property))
  );
}

/**
 * Reduces McpFn validation issues to value-free leaf failures on both
 * schema engines. Ajv runs under Node; @cfworker/json-schema runs on Workers
 * and additionally reports the subschema that contained a failure, a boolean
 * `false` schema, and an `additionalProperties` failure for a declared property
 * whose own value was invalid. Those additions are dropped, as is a combinator
 * branch's rejection of a property its sibling branch declares, so a client is
 * never told that a declared property is unknown. The remaining issues are
 * sorted by instance path, schema path and property name for stable output.
 */
export function normalizeMcpSchemaIssues(
  reported: readonly McpFnSchemaIssue[],
  schema?: McpFnJsonSchema,
): McpFnSchemaIssue[] {
  const issues = reported.map(restoreEmptyPropertyName);
  const rejectedLocations = new Set(
    issues.flatMap((issue) =>
      issue.keyword === "additionalProperties" && issue.rejectedProperty !== undefined
        ? [childInstancePath(issue.instancePath, issue.rejectedProperty)]
        : [],
    ),
  );
  const leaves = issues.filter((issue) =>
    issue.keyword === "false"
      ? !rejectedLocations.has(issue.instancePath)
      : !rejectedPropertyIsDeclared(issue, schema),
  );
  return leaves
    .filter(
      (issue) =>
        issue.schemaPath === "#" ||
        !leaves.some(
          (other) =>
            other !== issue &&
            other.schemaPath.startsWith(`${issue.schemaPath}/`) &&
            atOrBeneath(other.instancePath, issue.instancePath),
        ),
    )
    .map((issue) => ({
      path: issue.instancePath,
      instancePath: issue.instancePath,
      schemaPath: issue.schemaPath,
      keyword: issue.keyword,
      message: structuralMessage(issue),
      ...(issue.rejectedProperty !== undefined
        ? { rejectedProperty: issue.rejectedProperty }
        : {}),
      ...(issue.missingProperty !== undefined
        ? { missingProperty: issue.missingProperty }
        : {}),
    }))
    .toSorted(
      (left, right) =>
        compare(left.instancePath, right.instancePath) ||
        compare(left.schemaPath, right.schemaPath) ||
        compare(left.rejectedProperty ?? "", right.rejectedProperty ?? "") ||
        compare(left.missingProperty ?? "", right.missingProperty ?? ""),
    );
}

function compare(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

function isJsonObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function amendmentField(path: readonly PropertyKey[]): string {
  let field = "";
  for (const part of path) {
    field +=
      typeof part === "number"
        ? `[${String(part)}]`
        : `${field ? "." : ""}${String(part)}`;
  }
  return field || "arguments";
}

function collectAmendmentSchemaIssues(
  faults: ValidationFaults,
  args: Record<string, unknown>,
  issues: readonly z.core.$ZodIssue[],
  prefix: readonly PropertyKey[] = [],
): void {
  for (const issue of issues) {
    const path = [...prefix, ...issue.path];
    const field = amendmentField(path);
    if (
      issue.code === "invalid_union" &&
      path[0] === "changes" &&
      typeof path[1] === "number"
    ) {
      const row: unknown = Array.isArray(args.changes)
        ? args.changes[path[1]]
        : undefined;
      if (isJsonObject(row)) {
        const branch =
          typeof row.operation === "string"
            ? ["add", "replace", "delete"].indexOf(row.operation)
            : -1;
        if (branch >= 0) {
          collectAmendmentSchemaIssues(faults, args, issue.errors[branch] ?? [], path);
          continue;
        }
        if (faults.has(`${field}.operation`)) continue;
      }
    }
    if (issue.code === "unrecognized_keys") {
      const unknown = `${field}.[unknown]`;
      if (faults.has(unknown)) continue;
      const error = new DomainError(
        "VALIDATION_FAILED",
        `${unknown} is not supported`,
        400,
      );
      issue.keys.forEach(() => {
        faults.add(error, unknown, "Remove the unknown field");
      });
      continue;
    }
    if (faults.has(field)) continue;
    const expected =
      issue.code === "invalid_type"
        ? `A value of type ${issue.expected}`
        : issue.code === "too_small"
          ? `At least ${String(issue.minimum)}`
          : issue.code === "too_big"
            ? `At most ${String(issue.maximum)}`
            : "A value matching the tool's input schema";
    faults.add(
      new DomainError("VALIDATION_FAILED", `${field} is invalid`, 400),
      field,
      expected,
    );
  }
}

export function collectMcpAmendmentFaults(
  args: Record<string, unknown>,
  issues: readonly z.core.$ZodIssue[],
): DomainError {
  const faults = new ValidationFaults();
  const structural = (section: string) =>
    issues.filter((issue) => issue.path[0] === section);
  collectAmendmentSchemaIssues(
    faults,
    args,
    issues.filter(
      (issue) =>
        !["changes", "learning", "caller"].some((section) => issue.path[0] === section),
    ),
  );
  collectAmendmentOperations(args.changes, faults);
  collectAmendmentSchemaIssues(faults, args, structural("changes"));
  collectLearningMetadata(args.learning, faults);
  collectAmendmentSchemaIssues(faults, args, structural("learning"));
  collectAmendmentSchemaIssues(faults, args, structural("caller"));
  const fallback = {
    field: "arguments",
    fault: "Amendment arguments are invalid",
    expected: "Arguments matching the tool's input schema",
  };
  return (
    faults.error() ??
    new DomainError("VALIDATION_FAILED", fallback.fault, 400, {
      field: fallback.field,
      faults: encodeValidationFaults([fallback]),
      faultCount: 1,
    })
  );
}

function isPlainFieldName(name: string): boolean {
  return /^[a-z][A-Za-z0-9]{0,31}$/u.test(name);
}

export function redactAmendmentIssues(
  issues: McpFnSchemaIssue[],
  allowPlainRootNames: boolean,
): McpFnSchemaIssue[] {
  // A Workers false-schema issue can name the rejected key in its instance path.
  return issues
    .filter((issue) => issue.keyword !== "false")
    .map((issue) => {
      if (
        issue.rejectedProperty === undefined ||
        (allowPlainRootNames &&
          issue.instancePath === "/" &&
          isPlainFieldName(issue.rejectedProperty))
      ) {
        return issue;
      }
      const redacted = { ...issue, rejectedProperty: "[unknown]" };
      return { ...redacted, message: structuralMessage(redacted) };
    });
}

export function amendmentWireIssues(
  args: Record<string, unknown>,
  reported: readonly McpFnSchemaIssue[],
  schema: McpFnJsonSchema,
): McpFnSchemaIssue[] {
  const normalized = normalizeMcpSchemaIssues(reported, schema);
  const reportedRootKeys = new Set(
    normalized
      .filter((issue) => issue.instancePath === "/")
      .map((issue) => issue.rejectedProperty),
  );
  // Ajv can stop before checking unknown properties when a required field is absent.
  const missingIssues = Object.keys(args)
    .filter((key) => !declaresProperty(schema, key) && !reportedRootKeys.has(key))
    .slice(0, 50)
    .map((rejectedProperty) => {
      const issue = {
        path: "/",
        instancePath: "/",
        schemaPath: "#/additionalProperties",
        keyword: "additionalProperties",
        rejectedProperty,
        message: "",
      };
      return { ...issue, message: structuralMessage(issue) };
    });
  return redactAmendmentIssues([...normalized, ...missingIssues], true);
}

/** Reads the structural fields used for normalization and discards the validator's original message. */
function schemaIssue(value: unknown): McpFnSchemaIssue | null {
  if (
    !isJsonObject(value) ||
    typeof value.instancePath !== "string" ||
    typeof value.schemaPath !== "string" ||
    typeof value.keyword !== "string"
  ) {
    return null;
  }
  return {
    path: value.instancePath,
    instancePath: value.instancePath,
    schemaPath: value.schemaPath,
    keyword: value.keyword,
    message: "",
    ...(typeof value.rejectedProperty === "string"
      ? { rejectedProperty: value.rejectedProperty }
      : {}),
    ...(typeof value.missingProperty === "string"
      ? { missingProperty: value.missingProperty }
      : {}),
  };
}

/** Rewrites McpFn's invalid-arguments payload in place; true when it changed. */
function normalizeInvalidArgumentsPayload(
  payload: unknown,
  schema?: McpFnJsonSchema,
): boolean {
  if (
    !isJsonObject(payload) ||
    payload.ok !== false ||
    !isJsonObject(payload.error) ||
    payload.error.code !== INVALID_ARGUMENTS_CODE ||
    !isJsonObject(payload.error.details) ||
    !Array.isArray(payload.error.details.issues)
  ) {
    return false;
  }
  const issues = payload.error.details.issues.map(schemaIssue);
  const normalized = normalizeMcpSchemaIssues(
    issues.filter((issue): issue is McpFnSchemaIssue => issue !== null),
    schema,
  );
  const amendment =
    declaresProperty(schema, "includeResult") &&
    declaresProperty(schema, "changes") &&
    declaresProperty(schema, "learning");
  payload.error.details.issues = amendment
    ? redactAmendmentIssues(normalized)
    : normalized;
  if (
    amendment &&
    payload.error.details.lifecycleStage === "invalid-arguments-handler"
  ) {
    payload.error.details.lifecycleStage = "input-validation";
  }
  return true;
}

/**
 * Applies normalizeMcpSchemaIssues to a tools/call error result. McpFn writes
 * the error payload into text content and, for tools without an output schema,
 * into structuredContent; both copies are rewritten.
 */
export function normalizeInvalidArgumentsResult(
  result: Record<string, unknown>,
  schema?: McpFnJsonSchema,
): boolean {
  if (result.isError !== true) return false;
  let changed = false;
  if (normalizeInvalidArgumentsPayload(result.structuredContent, schema))
    changed = true;
  if (!Array.isArray(result.content)) return changed;
  for (const item of result.content) {
    if (!isJsonObject(item) || item.type !== "text" || typeof item.text !== "string") {
      continue;
    }
    let payload: unknown;
    try {
      payload = JSON.parse(item.text);
    } catch {
      continue;
    }
    if (normalizeInvalidArgumentsPayload(payload, schema)) {
      item.text = JSON.stringify(payload, null, 2);
      changed = true;
    }
  }
  return changed;
}
