import { BundlePathError, normalizeBundlePath, sha256Hex } from "@skillplane/storage";
import { DomainError, ValidationFaults } from "./errors.js";
import { object, requiredDeclaredText } from "./validation.js";

export type AmendmentFileOperationName = "add" | "replace" | "delete";

export interface AmendmentFileOperation {
  readonly operation: AmendmentFileOperationName;
  readonly path: string;
  readonly expectedSha256: string | null;
  readonly contentBase64: string | null;
}

export const ADD_EXPECTED_SHA256 = "leave it out or send null for a new file";

const OPERATION_KEYS = new Set([
  "operation",
  "path",
  "expectedSha256",
  "content",
  "contentBase64",
]);

function decodeBase64(value: string, field: string): Uint8Array {
  if (
    value.length > 8 * 1024 * 1024 ||
    !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/u.test(value)
  ) {
    throw new DomainError("VALIDATION_FAILED", `${field} is invalid base64`, 400, {
      field,
    });
  }
  try {
    const binary = atob(value);
    const bytes = new Uint8Array(binary.length);
    for (let index = 0; index < bytes.length; index += 1) {
      bytes[index] = binary.charCodeAt(index);
    }
    return bytes;
  } catch {
    throw new DomainError("VALIDATION_FAILED", `${field} is invalid base64`, 400, {
      field,
    });
  }
}

function operationContent(operation: AmendmentFileOperation): string {
  if (operation.contentBase64 === null) {
    throw new DomainError(
      "VALIDATION_FAILED",
      "changes.contentBase64 is required for add and replace operations",
      400,
      { field: "changes.contentBase64" },
    );
  }
  return operation.contentBase64;
}

function parseOperationContent(
  row: Record<string, unknown>,
  operation: AmendmentFileOperationName,
  field: string,
): string | null {
  const hasText = typeof row.content === "string";
  const hasBase64 = typeof row.contentBase64 === "string";
  if (operation === "delete" ? hasText || hasBase64 : hasText === hasBase64) {
    throw new DomainError(
      "VALIDATION_FAILED",
      operation === "delete"
        ? "Delete operations cannot include content"
        : "Add and replace operations require exactly one content encoding",
      400,
      { field },
    );
  }
  if (operation === "delete") return null;
  const bytes = hasText
    ? new TextEncoder().encode(row.content as string)
    : decodeBase64(row.contentBase64 as string, `${field}.contentBase64`);
  let binary = "";
  // Spread in parts: one call takes only a limited number of arguments.
  for (let start = 0; start < bytes.length; start += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(start, start + 0x8000));
  }
  return btoa(binary);
}

function parsePath(value: unknown, field: string, paths: Set<string>): string {
  let path: string;
  try {
    // The base bundle's kind decides whether AGENTS.md is amendable.
    path = normalizeBundlePath(requiredDeclaredText(value, field), false, {
      allowInstructionsEntrypoint: true,
    });
  } catch (error) {
    if (error instanceof BundlePathError) {
      throw new DomainError(error.code, error.message, 400, { field });
    }
    throw error;
  }
  if (path === "skill.json" || path === "skill.lock.json") {
    throw new DomainError(
      "VALIDATION_FAILED",
      "Skill manifests and locks are generated and cannot be amended directly",
      400,
      { field },
    );
  }
  const collision = path.toLocaleLowerCase("en");
  if (paths.has(collision)) {
    throw new DomainError(
      "VALIDATION_FAILED",
      "Each amended path may appear only once",
      400,
      { field },
    );
  }
  paths.add(collision);
  return path;
}

export function collectAmendmentOperations(
  value: unknown,
  faults: ValidationFaults,
): readonly AmendmentFileOperation[] {
  if (!Array.isArray(value) || value.length < 1 || value.length > 100) {
    faults.add(
      new DomainError(
        "VALIDATION_FAILED",
        "changes must contain between 1 and 100 file operations",
        400,
      ),
      "changes",
      "An array of 1 to 100 operations",
    );
    return [];
  }
  const paths = new Set<string>();
  const operations: AmendmentFileOperation[] = [];
  for (const [index, entry] of value.entries()) {
    const field = `changes[${String(index)}]`;
    const row = faults.check(field, "A file operation object", () =>
      object(entry, field),
    );
    if (!row) continue;
    faults.keys(row, OPERATION_KEYS, field);

    const operation = faults.check(
      `${field}.operation`,
      "add, replace, or delete",
      () => {
        const name = row.operation;
        if (name === "add" || name === "replace" || name === "delete") return name;
        throw new DomainError(
          "VALIDATION_FAILED",
          `${field}.operation must be add, replace, or delete`,
          400,
        );
      },
    );
    const pathField = `${field}.path`;
    const path = faults.check(pathField, "A unique amendable bundle path", () =>
      parsePath(row.path, pathField, paths),
    );
    if (!operation) continue;

    const expectedField = `${field}.expectedSha256`;
    const expectedSha256 = faults.check(
      expectedField,
      operation === "add" ? ADD_EXPECTED_SHA256 : "A lowercase SHA-256 digest",
      () => {
        if (operation === "add") {
          if (row.expectedSha256 == null) return null;
          throw new DomainError("VALIDATION_FAILED", ADD_EXPECTED_SHA256, 400);
        }
        const digest =
          typeof row.expectedSha256 === "string" ? row.expectedSha256.trim() : null;
        if (digest !== null && /^[a-f0-9]{64}$/u.test(digest)) return digest;
        throw new DomainError(
          "VALIDATION_FAILED",
          "Replace and delete operations require a SHA-256 digest",
          400,
        );
      },
    );
    const contentField = `${field}.contentBase64`;
    const contentBase64 = faults.check(
      typeof row.contentBase64 === "string" &&
        typeof row.content !== "string" &&
        operation !== "delete"
        ? contentField
        : field,
      operation === "delete"
        ? "No content"
        : "Exactly one of content or valid contentBase64",
      () => parseOperationContent(row, operation, field),
    );
    if (
      path !== undefined &&
      expectedSha256 !== undefined &&
      contentBase64 !== undefined
    ) {
      operations.push({ operation, path, expectedSha256, contentBase64 });
    }
  }
  return operations;
}

export function parseAmendmentOperations(
  value: unknown,
): readonly AmendmentFileOperation[] {
  const faults = new ValidationFaults();
  const operations = collectAmendmentOperations(value, faults);
  faults.finish();
  return operations;
}

export async function applyAmendmentOperations(
  baseFiles: ReadonlyMap<string, Uint8Array>,
  operations: readonly AmendmentFileOperation[],
): Promise<ReadonlyMap<string, Uint8Array>> {
  const files = new Map<string, Uint8Array>(
    [...baseFiles.entries()]
      .filter(([path]) => path !== "skill.json")
      .map(([path, bytes]) => [path, bytes.slice()] as const),
  );
  const faults = new ValidationFaults();
  for (const [index, operation] of operations.entries()) {
    const field = `changes[${String(index)}]`;
    const current = files.get(operation.path);
    if (operation.operation === "add") {
      if (current) {
        faults.add(
          new DomainError("SKILL_VERSION_CONFLICT", "Cannot add an existing file", 409),
          `${field}.path`,
          "A path absent from the base version",
        );
        continue;
      }
      files.set(
        operation.path,
        decodeBase64(operationContent(operation), "changes.contentBase64"),
      );
      continue;
    }
    if (!current || (await sha256Hex(current)) !== operation.expectedSha256) {
      faults.add(
        new DomainError(
          "SKILL_VERSION_CONFLICT",
          "Expected digest does not match the base file",
          409,
        ),
        `${field}.expectedSha256`,
        "The file's digest in the base version",
      );
      continue;
    }
    if (operation.operation === "delete") {
      files.delete(operation.path);
    } else {
      files.set(
        operation.path,
        decodeBase64(operationContent(operation), "changes.contentBase64"),
      );
    }
  }
  faults.finish();
  return files;
}
