import { stableJson } from "@skillplane/storage";
import { DomainError, ValidationFaults } from "./errors.js";

export const LEARNING_CONFIDENCES = ["low", "medium", "high"] as const;
export type LearningConfidence = (typeof LEARNING_CONFIDENCES)[number];

export interface LearningEvidence {
  readonly kind: string;
  readonly reference: string;
  readonly description: string;
}

export interface LearningValidation {
  readonly kind: string;
  readonly status: "passed" | "failed" | "not_run";
  readonly description: string;
}

export interface LearningExternalReference {
  readonly label: string;
  readonly url: string;
}

export interface LearningMetadata {
  readonly summary: string;
  readonly observation: string;
  readonly rationale: string;
  readonly confidence: LearningConfidence;
  readonly evidence: readonly LearningEvidence[];
  readonly evidenceUnavailableReason: string | null;
  readonly validation: readonly LearningValidation[];
  readonly validationNotRunReason: string | null;
  readonly sourceContextId: string | null;
  readonly sourceContextRevisionId: string | null;
  readonly sourceContextDigest: string | null;
  readonly tags: readonly string[];
  readonly externalReferences: readonly LearningExternalReference[];
  readonly extra: Readonly<Record<string, unknown>>;
}

const TOP_LEVEL_KEYS = new Set([
  "summary",
  "observation",
  "rationale",
  "confidence",
  "evidence",
  "evidenceUnavailableReason",
  "validation",
  "validationNotRunReason",
  "sourceContextId",
  "sourceContextRevisionId",
  "sourceContextDigest",
  "tags",
  "externalReferences",
  "extra",
]);

const SECRET_KEY =
  /(?:^|[_-])(secret|password|passwd|token|api[_-]?key|private[_-]?key|credential)(?:$|[_-])/iu;
const SECRET_VALUE =
  /(?:-----BEGIN [A-Z ]*PRIVATE KEY-----|(?:sk|ghp|github_pat|xox[baprs])[-_][A-Za-z0-9_-]{16,})/u;

function invalid(message: string, field?: string): never {
  throw new DomainError(
    "LEARNING_METADATA_INVALID",
    message,
    400,
    field ? { field } : undefined,
  );
}

function object(value: unknown, field: string): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return invalid(`${field} must be an object`, field);
  }
  return value as Record<string, unknown>;
}

function text(
  value: unknown,
  field: string,
  maximum: number,
  required = true,
): string | null {
  if (value === null || value === undefined) {
    if (!required) return null;
    return invalid(`${field} is required`, field);
  }
  if (typeof value !== "string") return invalid(`${field} must be text`, field);
  const normalized = value.trim();
  if ((!normalized && required) || normalized.length > maximum) {
    return invalid(
      `${field} must be ${required ? "between 1 and" : "at most"} ${String(maximum)} characters`,
      field,
    );
  }
  if (normalized && SECRET_VALUE.test(normalized)) {
    return invalid(`${field} appears to contain a secret and was not stored`, field);
  }
  return normalized || null;
}

function requiredText(value: unknown, field: string, maximum: number): string {
  const result = text(value, field, maximum);
  if (result === null) return invalid(`${field} is required`, field);
  return result;
}

function fault(
  faults: ValidationFaults,
  field: string,
  message: string,
  expected: string,
): void {
  faults.add(
    new DomainError("LEARNING_METADATA_INVALID", message, 400),
    field,
    expected,
  );
}

function collectText(
  faults: ValidationFaults,
  value: unknown,
  field: string,
  maximum: number,
  required: true,
): string;
function collectText(
  faults: ValidationFaults,
  value: unknown,
  field: string,
  maximum: number,
  required: false,
): string | null | undefined;
function collectText(
  faults: ValidationFaults,
  value: unknown,
  field: string,
  maximum: number,
  required: boolean,
): string | null | undefined {
  const parsed = faults.check(field, `Text up to ${String(maximum)} characters`, () =>
    required ? requiredText(value, field, maximum) : text(value, field, maximum, false),
  );
  return required ? (parsed ?? "") : parsed;
}

function entries<T>(
  faults: ValidationFaults,
  value: unknown,
  field: string,
  maximum: number,
  read: (entry: unknown, path: string) => T,
  noun = "entries",
): T[] | undefined {
  if (!Array.isArray(value) || value.length > maximum) {
    fault(
      faults,
      field,
      `${field} must contain at most ${String(maximum)} ${noun}`,
      `An array of at most ${String(maximum)} ${noun}`,
    );
    return undefined;
  }
  return value.map((entry, index) => read(entry, `${field}[${String(index)}]`));
}

function collectExtra(
  faults: ValidationFaults,
  value: unknown,
  field: string,
  depth: number,
  keyCounter: { count: number },
): unknown {
  if (depth > 8) {
    fault(
      faults,
      field,
      "learning.extra exceeds the maximum depth of 8",
      "At most 8 levels",
    );
    return null;
  }
  if (value === null || typeof value === "boolean") return value;
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "number") {
    fault(faults, field, `${field} must contain finite numbers`, "A finite number");
    return null;
  }
  if (typeof value === "string") {
    if (value.length > 4_000) {
      fault(
        faults,
        field,
        `${field} contains an oversized string`,
        "Text up to 4000 characters",
      );
    } else if (SECRET_VALUE.test(value)) {
      fault(
        faults,
        field,
        `${field} appears to contain a secret and was not stored`,
        "Text without secrets",
      );
    }
    return value;
  }
  if (Array.isArray(value)) {
    return (
      entries(faults, value, field, 100, (entry, path) =>
        collectExtra(faults, entry, path, depth + 1, keyCounter),
      ) ?? null
    );
  }
  if (!value || typeof value !== "object") {
    fault(faults, field, `${field} contains an unsupported value`, "A JSON value");
    return null;
  }
  const result: [string, unknown][] = [];
  for (const [key, entry] of Object.entries(value)) {
    keyCounter.count += 1;
    if (keyCounter.count > 200) {
      if (keyCounter.count === 201) {
        fault(
          faults,
          field,
          "learning.extra contains more than 200 keys",
          "At most 200 keys",
        );
      }
      break;
    }
    const child = `${field}.[unknown]`;
    if (key.length > 120) {
      fault(
        faults,
        child,
        `${field} contains an oversized key`,
        "A key up to 120 characters",
      );
    } else if (SECRET_KEY.test(key) || SECRET_VALUE.test(key)) {
      fault(
        faults,
        child,
        `${child} is secret-like and was not stored`,
        "A key without secrets",
      );
    }
    result.push([key, collectExtra(faults, entry, child, depth + 1, keyCounter)]);
  }
  return Object.fromEntries(result);
}

const EVIDENCE_KEYS = new Set(["kind", "reference", "description"]);
const VALIDATION_KEYS = new Set(["kind", "status", "description"]);
const REFERENCE_KEYS = new Set(["label", "url"]);

export function collectLearningMetadata(
  value: unknown,
  faults: ValidationFaults,
): LearningMetadata | undefined {
  const row = faults.check("learning", "A learning object", () =>
    object(value, "learning"),
  );
  if (!row) return undefined;
  faults.keys(row, TOP_LEVEL_KEYS, "learning", "LEARNING_METADATA_INVALID");
  if (
    typeof row.confidence !== "string" ||
    !(LEARNING_CONFIDENCES as readonly string[]).includes(row.confidence)
  ) {
    fault(
      faults,
      "learning.confidence",
      "learning.confidence must be low, medium, or high",
      "low, medium, or high",
    );
  }

  const entryObject = (entry: unknown, field: string, keys: ReadonlySet<string>) => {
    const item = faults.check(field, "An object", () => object(entry, field));
    if (item) faults.keys(item, keys, field, "LEARNING_METADATA_INVALID");
    return item;
  };
  const readText = (input: unknown, field: string, maximum: number) =>
    collectText(faults, input, field, maximum, true);
  const optionalText = (name: string, maximum: number) =>
    collectText(faults, row[name], `learning.${name}`, maximum, false);

  const evidence = entries(
    faults,
    row.evidence ?? [],
    "learning.evidence",
    50,
    (entry, field) => {
      const item = entryObject(entry, field, EVIDENCE_KEYS);
      if (!item) return [];
      return [
        {
          kind: readText(item.kind, `${field}.kind`, 80),
          reference: readText(item.reference, `${field}.reference`, 2_000),
          description: readText(item.description, `${field}.description`, 2_000),
        },
      ];
    },
  );
  const evidenceUnavailableReason = optionalText("evidenceUnavailableReason", 2_000);
  if (evidence?.length === 0 && evidenceUnavailableReason === null) {
    fault(
      faults,
      "learning.evidence",
      "learning.evidence requires an entry or an explicit unavailable reason",
      "An evidence entry or evidenceUnavailableReason",
    );
  }

  const validation = entries(
    faults,
    row.validation ?? [],
    "learning.validation",
    50,
    (entry, field) => {
      const item = entryObject(entry, field, VALIDATION_KEYS);
      if (!item) return [];
      if (
        item.status !== "passed" &&
        item.status !== "failed" &&
        item.status !== "not_run"
      ) {
        fault(
          faults,
          `${field}.status`,
          `${field}.status must be passed, failed, or not_run`,
          "passed, failed, or not_run",
        );
      }
      return [
        {
          kind: readText(item.kind, `${field}.kind`, 80),
          status: item.status as LearningValidation["status"],
          description: readText(item.description, `${field}.description`, 2_000),
        },
      ];
    },
  );
  const validationNotRunReason = optionalText("validationNotRunReason", 2_000);
  if (validation?.length === 0 && validationNotRunReason === null) {
    fault(
      faults,
      "learning.validation",
      "learning.validation requires an entry or an explicit not-run reason",
      "A validation entry or validationNotRunReason",
    );
  }

  const tagsValue = entries(
    faults,
    row.tags ?? [],
    "learning.tags",
    30,
    (tag, field) => readText(tag, field, 80),
    "tags",
  );
  const tags = [...new Set(tagsValue)].sort((left, right) =>
    left.localeCompare(right, "en"),
  );
  const extra = collectExtra(faults, row.extra ?? {}, "learning.extra", 1, {
    count: 0,
  });
  if (
    extra !== undefined &&
    new TextEncoder().encode(stableJson(extra)).byteLength > 32 * 1024
  ) {
    fault(faults, "learning.extra", "learning.extra exceeds 32 KiB", "At most 32 KiB");
  }

  return {
    summary: readText(row.summary, "learning.summary", 2_000),
    observation: readText(row.observation, "learning.observation", 10_000),
    rationale: readText(row.rationale, "learning.rationale", 10_000),
    confidence: row.confidence as LearningConfidence,
    evidence: evidence?.flat() ?? [],
    evidenceUnavailableReason: evidenceUnavailableReason ?? null,
    validation: validation?.flat() ?? [],
    validationNotRunReason: validationNotRunReason ?? null,
    sourceContextId: optionalText("sourceContextId", 240) ?? null,
    sourceContextRevisionId: optionalText("sourceContextRevisionId", 240) ?? null,
    sourceContextDigest: optionalText("sourceContextDigest", 80) ?? null,
    tags,
    externalReferences:
      entries(
        faults,
        row.externalReferences ?? [],
        "learning.externalReferences",
        20,
        (entry, field) => {
          const item = entryObject(entry, field, REFERENCE_KEYS);
          if (!item) return [];
          const urlField = `${field}.url`;
          const url = readText(item.url, urlField, 2_000);
          if (!faults.has(urlField)) {
            try {
              const parsed = new URL(url);
              if (parsed.protocol === "http:" || parsed.protocol === "https:") {
                const label = readText(item.label, `${field}.label`, 160);
                return [{ label, url: parsed.toString() }];
              }
              fault(
                faults,
                urlField,
                `${urlField} must use http or https`,
                "An absolute HTTP or HTTPS URL",
              );
            } catch {
              fault(
                faults,
                urlField,
                `${urlField} must be an absolute URL`,
                "An absolute HTTP or HTTPS URL",
              );
            }
          }
          readText(item.label, `${field}.label`, 160);
          return [];
        },
      )?.flat() ?? [],
    extra: extra as Record<string, unknown>,
  };
}

export function parseLearningMetadata(value: unknown): LearningMetadata {
  const faults = new ValidationFaults();
  const learning = collectLearningMetadata(value, faults);
  faults.finish();
  if (!learning) throw new Error("Validated learning metadata was not parsed");
  return learning;
}
