export type DomainErrorCode =
  | "AUTHENTICATION_REQUIRED"
  | "AUTH_CSRF_INVALID"
  | "AUTH_INVALID"
  | "FORBIDDEN"
  | "NOT_FOUND"
  | "VALIDATION_FAILED"
  | "CONFLICT"
  | "GIT_SOURCE_LEASE_LOST"
  | "GIT_SOURCE_AUTH_FAILED"
  | "GITHUB_APP_NOT_CONFIGURED"
  | "GITHUB_INSTALL_STATE_INVALID"
  | "GITHUB_INSTALL_STATE_REPLAYED"
  | "GITHUB_INSTALLATION_NOT_ACCESSIBLE"
  | "GITHUB_INSTALLATION_BOUND_ELSEWHERE"
  | "GITHUB_INSTALLATION_LIMIT_REACHED"
  | "SKILL_DEPENDENCY_CONFLICT"
  | "SKILL_KIND_UNSUPPORTED"
  | "SKILL_VERSION_REVOKED"
  | "VERIFICATION_INVALID"
  | "RATE_LIMITED"
  | "SERVICE_UNAVAILABLE"
  | "WORKSPACE_FORBIDDEN"
  | "WORKSPACE_REGION_UNAVAILABLE"
  | "WORKSPACE_SLUG_CONFLICT"
  | "WORKSPACE_FINAL_OWNER"
  | "INVITATION_INVALID"
  | "INVITATION_EXPIRED"
  | "INVITATION_REVOKED"
  | "INVITATION_USED"
  | "INVITATION_EMAIL_MISMATCH"
  | "SERVICE_PRINCIPAL_INVALID"
  | "AUTH_SCOPE_REQUIRED"
  | "SKILL_SLUG_CONFLICT"
  | "SKILL_NOT_FOUND"
  | "SKILL_VERSION_NOT_FOUND"
  | "SKILL_VERSION_CONFLICT"
  | "SKILL_METADATA_CONFLICT"
  | "SKILL_PUBLISH_CONFLICT"
  | "LEARNING_METADATA_INVALID"
  | "AMENDMENT_POLICY_INVALID"
  | "AMENDMENT_POLICY_CONFLICT"
  | "AMENDMENT_POLICY_DENIED"
  | "PUBLISHING_RULE_INVALID"
  | "PUBLISHING_RULE_CONFLICT"
  | "PUBLISHING_CONFIRMATION_CONFLICT"
  | "REVIEW_NOTICE_INVALID"
  | "REVIEW_NOTICE_CONFLICT"
  | "AMENDMENT_NOT_FOUND"
  | "REVIEW_NOT_FOUND"
  | "SKILL_ARCHIVED"
  | "SKILL_VISIBILITY_INVALID"
  | "SKILL_BUNDLE_INVALID"
  | "SKILL_BUNDLE_TOO_LARGE"
  | "SKILL_PATH_INVALID"
  | "SKILL_PATH_DUPLICATE"
  | "SKILL_LINK_INVALID"
  | "SKILL_FILE_NOT_FOUND"
  | "CONTEXT_NOT_FOUND"
  | "CONTEXT_ARCHIVED"
  | "CONTEXT_SLUG_CONFLICT"
  | "CONTEXT_LIMIT_REACHED"
  | "CONTEXT_REVISION_CONFLICT"
  | "CONTEXT_METADATA_CONFLICT"
  | "NOTE_NOT_FOUND"
  | "NOTE_ARCHIVED"
  | "NOTE_LIMIT_REACHED"
  | "NOTE_REVISION_CONFLICT"
  | "R2_WRITE_FAILED"
  | "R2_READ_FAILED"
  | "R2_OBJECT_MISMATCH"
  | "R2_CLEANUP_FAILED"
  | "CURSOR_INVALID"
  | "CURSOR_FILTER_MISMATCH"
  | "IDEMPOTENCY_KEY_REQUIRED"
  | "IDEMPOTENCY_KEY_REUSED"
  | "IDEMPOTENCY_IN_PROGRESS"
  | "AUDIT_WRITE_FAILED";

export class DomainError extends Error {
  readonly code: DomainErrorCode;
  readonly status: 400 | 401 | 403 | 404 | 409 | 429 | 500 | 502 | 503;
  readonly details: Readonly<Record<string, unknown>> | undefined;

  constructor(
    code: DomainErrorCode,
    message: string,
    status: DomainError["status"],
    details?: Readonly<Record<string, unknown>>,
  ) {
    super(message);
    this.name = "DomainError";
    this.code = code;
    this.status = status;
    this.details = details;
  }
}

export interface ValidationFault {
  readonly field: string;
  readonly fault: string;
  readonly expected: string;
}

export const MAX_FAULTS = 50;
export const MAX_FAULT_TEXT_LENGTH = 16_384;

export function encodeValidationFaults(faults: readonly ValidationFault[]): string {
  const entries: string[] = [];
  let length = 2;
  for (const fault of faults.slice(0, MAX_FAULTS)) {
    const entry = JSON.stringify(fault);
    length += entry.length + (entries.length > 0 ? 1 : 0);
    if (length > MAX_FAULT_TEXT_LENGTH) break;
    entries.push(entry);
  }
  return `[${entries.join(",")}]`;
}

export class ValidationFaults {
  private first: DomainError | undefined;
  private readonly entries: ValidationFault[] = [];
  private count = 0;
  private readonly fields = new Set<string>();

  has(field: string): boolean {
    return this.fields.has(field);
  }

  add(error: DomainError, field: string, expected: string): void {
    this.first ??= error;
    this.fields.add(field);
    this.count += 1;
    if (this.entries.length < MAX_FAULTS) {
      this.entries.push({ field, fault: error.message, expected });
    }
  }

  check<T>(field: string, expected: string, validate: () => T): T | undefined {
    try {
      return validate();
    } catch (error) {
      if (!(error instanceof DomainError)) throw error;
      this.add(error, field, expected);
      return undefined;
    }
  }

  keys(
    row: Record<string, unknown>,
    allowed: ReadonlySet<string>,
    parent: string,
    code: DomainErrorCode = "VALIDATION_FAILED",
  ): void {
    for (const key of Object.keys(row)) {
      if (allowed.has(key)) continue;
      const field = `${parent}.[unknown]`;
      this.add(
        new DomainError(code, `${field} is not supported`, 400),
        field,
        "Remove the unknown field",
      );
    }
  }

  error(): DomainError | undefined {
    if (!this.first) return undefined;
    return new DomainError(this.first.code, this.first.message, this.first.status, {
      field: this.entries[0]?.field,
      faults: encodeValidationFaults(this.entries),
      faultCount: this.count,
    });
  }

  finish(): void {
    const error = this.error();
    if (error) throw error;
  }
}
