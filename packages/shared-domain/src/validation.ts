import { DomainError } from "./errors.js";

export function object(value: unknown, field: string): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new DomainError("VALIDATION_FAILED", `${field} must be an object`, 400, {
      field,
    });
  }
  return value as Record<string, unknown>;
}

export function strictKeys(
  value: Record<string, unknown>,
  allowed: ReadonlySet<string>,
  field: string,
): void {
  const key = Object.keys(value).find((candidate) => !allowed.has(candidate));
  if (key) {
    throw new DomainError(
      "VALIDATION_FAILED",
      `${field}.${key} is not supported`,
      400,
      { field: `${field}.${key}` },
    );
  }
}

export function declaredText(
  value: unknown,
  field: string,
  required = true,
): string | null {
  if (value === null || value === undefined) {
    if (!required) return null;
    throw new DomainError("VALIDATION_FAILED", `${field} is required`, 400, {
      field,
    });
  }
  if (typeof value !== "string") {
    throw new DomainError("VALIDATION_FAILED", `${field} must be text`, 400, {
      field,
    });
  }
  const normalized = value.trim();
  if ((!normalized && required) || normalized.length > 200) {
    throw new DomainError(
      "VALIDATION_FAILED",
      `${field} must be ${required ? "between 1 and" : "at most"} 200 characters`,
      400,
      { field },
    );
  }
  return normalized || null;
}

export function requiredDeclaredText(value: unknown, field: string): string {
  const result = declaredText(value, field);
  if (result === null) {
    throw new DomainError("VALIDATION_FAILED", `${field} is required`, 400, {
      field,
    });
  }
  return result;
}
