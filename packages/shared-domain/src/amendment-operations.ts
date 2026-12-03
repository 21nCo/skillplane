import { BundlePathError, normalizeBundlePath, sha256Hex } from "@skillplane/storage";
import { DomainError } from "./errors.js";
import {
  declaredText,
  object,
  requiredDeclaredText,
  strictKeys,
} from "./validation.js";

export type AmendmentFileOperationName = "add" | "replace" | "delete";

export interface AmendmentFileOperation {
  readonly operation: AmendmentFileOperationName;
  readonly path: string;
  readonly expectedSha256: string | null;
  readonly contentBase64: string | null;
}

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
    return Uint8Array.from(atob(value), (character) => character.charCodeAt(0));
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

export function parseAmendmentOperations(
  value: unknown,
): readonly AmendmentFileOperation[] {
  if (!Array.isArray(value) || value.length < 1 || value.length > 100) {
    throw new DomainError(
      "VALIDATION_FAILED",
      "changes must contain between 1 and 100 file operations",
      400,
      { field: "changes" },
    );
  }
  const paths = new Set<string>();
  return value.map((entry, index) => {
    const field = `changes[${String(index)}]`;
    const row = object(entry, field);
    strictKeys(row, OPERATION_KEYS, field);
    if (!["add", "replace", "delete"].includes(String(row.operation))) {
      throw new DomainError(
        "VALIDATION_FAILED",
        `${field}.operation must be add, replace, or delete`,
        400,
        { field: `${field}.operation` },
      );
    }
    let path: string;
    try {
      // The base bundle's kind decides whether AGENTS.md is amendable.
      path = normalizeBundlePath(
        requiredDeclaredText(row.path, `${field}.path`),
        false,
        { allowInstructionsEntrypoint: true },
      );
    } catch (error) {
      if (error instanceof BundlePathError) {
        throw new DomainError(error.code, error.message, 400, {
          field: `${field}.path`,
        });
      }
      throw error;
    }
    if (path === "skill.json" || path === "skill.lock.json") {
      throw new DomainError(
        "VALIDATION_FAILED",
        "Skill manifests and locks are generated and cannot be amended directly",
        400,
        { field: `${field}.path` },
      );
    }
    const collision = path.toLocaleLowerCase("en");
    if (paths.has(collision)) {
      throw new DomainError(
        "VALIDATION_FAILED",
        "Each amended path may appear only once",
        400,
        { field: `${field}.path` },
      );
    }
    paths.add(collision);
    const operation = row.operation as AmendmentFileOperationName;
    const expected =
      row.expectedSha256 === null || row.expectedSha256 === undefined
        ? null
        : declaredText(row.expectedSha256, `${field}.expectedSha256`);
    if (
      (operation === "add" && expected !== null) ||
      (operation !== "add" && (expected === null || !/^[a-f0-9]{64}$/u.test(expected)))
    ) {
      throw new DomainError(
        "VALIDATION_FAILED",
        operation === "add"
          ? "Add operations require expectedSha256 to be null"
          : "Replace and delete operations require a SHA-256 digest",
        400,
        { field: `${field}.expectedSha256` },
      );
    }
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
    let contentBase64: string | null = null;
    if (operation !== "delete") {
      if (hasText) {
        const encoded = new TextEncoder().encode(row.content as string);
        contentBase64 = btoa(
          [...encoded].map((byte) => String.fromCharCode(byte)).join(""),
        );
      } else {
        const bytes = decodeBase64(
          row.contentBase64 as string,
          `${field}.contentBase64`,
        );
        contentBase64 = btoa(
          [...bytes].map((byte) => String.fromCharCode(byte)).join(""),
        );
      }
    }
    return { operation, path, expectedSha256: expected, contentBase64 };
  });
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
  for (const operation of operations) {
    const current = files.get(operation.path);
    if (operation.operation === "add") {
      if (current) {
        throw new DomainError(
          "SKILL_VERSION_CONFLICT",
          `Cannot add existing file ${operation.path}`,
          409,
          { path: operation.path },
        );
      }
      files.set(
        operation.path,
        decodeBase64(operationContent(operation), "changes.contentBase64"),
      );
      continue;
    }
    if (!current || (await sha256Hex(current)) !== operation.expectedSha256) {
      throw new DomainError(
        "SKILL_VERSION_CONFLICT",
        `Expected digest does not match ${operation.path}`,
        409,
        { path: operation.path },
      );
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
  return files;
}
