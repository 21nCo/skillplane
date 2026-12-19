import { strToU8, unzipSync, zipSync, type Unzipped, type Zippable } from "fflate";

const encoder = new TextEncoder();
const CANONICAL_MTIME = new Date("1980-01-01T00:00:00.000Z");
const REGULAR_FILE_MODE = 0o100644 << 16;
const MAX_COMPRESSED_BYTES = 10 * 1024 * 1024;

export interface EditableSkillMetadata {
  readonly name: string;
  readonly slug: string;
  readonly description: string;
  readonly tags: readonly string[];
}

export interface InspectedSkillBundle extends EditableSkillMetadata {
  readonly formatVersion: 1 | 2;
  readonly fileCount: number;
}

/** Orders paths by their NFC-normalized UTF-8 bytes for a deterministic manifest. */
function comparePaths(left: string, right: string): number {
  const leftBytes = encoder.encode(left.normalize("NFC"));
  const rightBytes = encoder.encode(right.normalize("NFC"));
  const limit = Math.min(leftBytes.length, rightBytes.length);
  for (let index = 0; index < limit; index += 1) {
    const difference = (leftBytes[index] ?? 0) - (rightBytes[index] ?? 0);
    if (difference !== 0) return difference;
  }
  return leftBytes.length - rightBytes.length;
}

/** Serializes JSON-compatible data with sorted object keys and preserved array order. */
function stableJson(value: unknown): string {
  if (
    value === null ||
    typeof value === "string" ||
    typeof value === "number" ||
    typeof value === "boolean"
  ) {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((entry) => stableJson(entry)).join(",")}]`;
  }
  if (typeof value === "object") {
    return `{${Object.entries(value as Record<string, unknown>)
      .sort(([left], [right]) => left.localeCompare(right, "en"))
      .map(([key, entry]) => `${JSON.stringify(key)}:${stableJson(entry)}`)
      .join(",")}}`;
  }
  throw new TypeError("Only JSON-compatible values can be serialized");
}

async function sha256Hex(bytes: Uint8Array): Promise<string> {
  const input = new Uint8Array(bytes.byteLength);
  input.set(bytes);
  const digest = await crypto.subtle.digest("SHA-256", input);
  return [...new Uint8Array(digest)]
    .map((byte) => byte.toString(16).padStart(2, "0"))
    .join("");
}

function mediaTypeForPath(path: string): string {
  const extension = path.split(".").at(-1)?.toLocaleLowerCase();
  const types: Readonly<Record<string, string>> = {
    css: "text/css; charset=utf-8",
    gif: "image/gif",
    html: "text/html; charset=utf-8",
    jpeg: "image/jpeg",
    jpg: "image/jpeg",
    js: "text/javascript; charset=utf-8",
    json: "application/json",
    md: "text/markdown; charset=utf-8",
    pdf: "application/pdf",
    png: "image/png",
    sh: "text/x-shellscript; charset=utf-8",
    svg: "image/svg+xml",
    txt: "text/plain; charset=utf-8",
    yaml: "application/yaml",
    yml: "application/yaml",
  };
  return extension ? (types[extension] ?? "application/octet-stream") : "text/plain";
}

export const SLUG_MAX_LENGTH = 120;
export const SLUG_FORMAT_HELP =
  "Use lowercase letters (a–z), digits, and single hyphens between words. If this field is blank, enter a slug.";

/**
 * Derives a slug of at most 120 characters, preferring a whole-word boundary.
 * Returns an empty string when the name has no usable ASCII letters or digits.
 */
export function slugFromName(name: string): string {
  const slug = name
    .trim()
    .toLocaleLowerCase()
    .replace(/[^a-z0-9]+/gu, "-")
    .replace(/^-|-$/gu, "");
  if (slug.length <= SLUG_MAX_LENGTH) return slug;
  const cut = slug.slice(0, SLUG_MAX_LENGTH + 1);
  const boundary = cut.lastIndexOf("-");
  return boundary > 0 ? cut.slice(0, boundary) : slug.slice(0, SLUG_MAX_LENGTH);
}

/** Canonicalizes names, slugs and tags and enforces the bundle metadata limits. */
function normalizeMetadata(metadata: EditableSkillMetadata): EditableSkillMetadata {
  const name = metadata.name.trim().replace(/\s+/gu, " ");
  const slug = metadata.slug.trim().toLocaleLowerCase();
  const tags = [...new Set(metadata.tags.map((tag) => tag.trim()).filter(Boolean))]
    .sort((left, right) => left.localeCompare(right, "en"))
    .slice(0, 30);
  if (!name || name.length > 160) {
    throw new Error("Skill name must contain 1 to 160 characters.");
  }
  if (slug.length > SLUG_MAX_LENGTH) {
    throw new Error("Skill slug must be 120 characters or fewer.");
  }
  if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/u.test(slug)) {
    throw new Error(
      "Skill slug must use lowercase letters, numbers, and single hyphens.",
    );
  }
  // Storage limits the description in UTF-8 bytes, not characters.
  if (new TextEncoder().encode(metadata.description).byteLength > 20_000) {
    throw new Error("Description must be 20,000 bytes (UTF-8) or fewer.");
  }
  if (tags.some((tag) => tag.length > 80)) {
    throw new Error("Tags must be 80 characters or fewer.");
  }
  return { name, slug, description: metadata.description, tags };
}

/** Rebuilds the manifest for the supplied files and preserves format 2 composition unless overridden. */
export async function buildSkillBundle(options: {
  readonly metadata: EditableSkillMetadata;
  readonly files: ReadonlyMap<string, Uint8Array>;
  readonly composition?: {
    dependencies: readonly unknown[];
    verify: boolean;
    blocking: boolean;
  };
}): Promise<Uint8Array> {
  const metadata = normalizeMetadata(options.metadata);
  const files = new Map([...options.files].filter(([path]) => path !== "skill.json"));
  const skillMarkdown = files.get("SKILL.md");
  if (!skillMarkdown || skillMarkdown.byteLength === 0) {
    throw new Error("SKILL.md is required and cannot be empty.");
  }
  const manifest = [];
  for (const [path, bytes] of [...files].sort(([left], [right]) =>
    comparePaths(left, right),
  )) {
    manifest.push({
      path,
      sha256: await sha256Hex(bytes),
      byteSize: bytes.byteLength,
      mediaType: mediaTypeForPath(path),
    });
  }
  const originalBytes = options.files.get("skill.json");
  const original = originalBytes
    ? (JSON.parse(new TextDecoder().decode(originalBytes)) as {
        formatVersion?: number;
        dependencies?: unknown[];
        entrypoints?: { verify?: string };
        verification?: { blocking?: boolean };
      })
    : null;
  const composition =
    options.composition ??
    (original?.formatVersion === 2
      ? {
          dependencies: original.dependencies ?? [],
          verify: Boolean(original.entrypoints?.verify),
          blocking: original.verification?.blocking ?? false,
        }
      : undefined);
  const skillJson = {
    ...(composition
      ? {
          formatVersion: 2,
          entrypoints: {
            execute: "SKILL.md",
            ...(composition.verify ? { verify: "verification/VERIFY.md" } : {}),
          },
          dependencies: composition.dependencies,
          ...(composition.verify
            ? {
                verification: {
                  claims: "verification/claims.json",
                  blocking: composition.blocking,
                },
              }
            : {}),
        }
      : { formatVersion: 1, entrypoint: "SKILL.md" }),
    ...metadata,
    files: manifest,
  };
  files.set("skill.json", strToU8(`${stableJson(skillJson)}\n`));
  return zipBundle(files);
}

/** An instructions bundle is exactly one root AGENTS.md plus its skill.json. */
export async function buildInstructionsBundle(options: {
  readonly metadata: EditableSkillMetadata;
  readonly document: string;
}): Promise<Uint8Array> {
  if (!options.document.trim()) {
    throw new Error("AGENTS.md is required and cannot be empty.");
  }
  const metadata = normalizeMetadata(options.metadata);
  const document = strToU8(options.document);
  const skillJson = {
    formatVersion: 1,
    kind: "instructions",
    entrypoint: "AGENTS.md",
    ...metadata,
    files: [
      {
        path: "AGENTS.md",
        sha256: await sha256Hex(document),
        byteSize: document.byteLength,
        mediaType: mediaTypeForPath("AGENTS.md"),
      },
    ],
  };
  return zipBundle(
    new Map([
      ["AGENTS.md", document],
      ["skill.json", strToU8(`${stableJson(skillJson)}\n`)],
    ]),
  );
}

/** Archives files in canonical order with fixed ZIP metadata and a compressed size limit. */
function zipBundle(files: ReadonlyMap<string, Uint8Array>): Uint8Array {
  const archive: Zippable = {};
  for (const [path, bytes] of [...files].sort(([left], [right]) =>
    comparePaths(left, right),
  )) {
    archive[path] = [
      bytes,
      {
        attrs: REGULAR_FILE_MODE,
        level: 6,
        mtime: CANONICAL_MTIME,
        os: 3,
      },
    ];
  }
  const output = zipSync(archive, {
    attrs: REGULAR_FILE_MODE,
    level: 6,
    mtime: CANONICAL_MTIME,
    os: 3,
  });
  if (output.byteLength > MAX_COMPRESSED_BYTES) {
    throw new Error("The compressed skill bundle exceeds 10 MiB.");
  }
  return output;
}

function requiredString(value: unknown, field: string, maxLength: number): string {
  if (typeof value !== "string" || !value.trim() || value.length > maxLength) {
    throw new Error(`${field} is missing or invalid.`);
  }
  return value;
}

function validDependency(value: unknown): boolean {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const d = value as Record<string, unknown>;
  return (
    [d.alias, d.workspace, d.skill].every(
      (v) =>
        typeof v === "string" &&
        v.length <= 120 &&
        /^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(v),
    ) &&
    typeof d.version === "string" &&
    d.version.trim().length > 0 &&
    d.version.length <= 200 &&
    ["execution", "verification", "both"].includes(String(d.scope)) &&
    ["include", "invoke"].includes(String(d.mode)) &&
    (d.required === undefined || typeof d.required === "boolean") &&
    (d.order === undefined ||
      (Number.isInteger(d.order) && Number(d.order) >= 0 && Number(d.order) <= 1000))
  );
}
export function inspectSkillBundle(bytes: Uint8Array): InspectedSkillBundle {
  if (bytes.byteLength === 0 || bytes.byteLength > MAX_COMPRESSED_BYTES) {
    throw new Error("Choose a non-empty ZIP bundle no larger than 10 MiB.");
  }
  let files: Unzipped;
  try {
    files = unzipSync(bytes);
  } catch {
    throw new Error("The selected file is not a readable ZIP bundle.");
  }
  if (!Object.hasOwn(files, "SKILL.md") || !Object.hasOwn(files, "skill.json")) {
    throw new Error("The bundle must contain root SKILL.md and skill.json files.");
  }
  let value: unknown;
  try {
    value = JSON.parse(
      new TextDecoder("utf-8", { fatal: true }).decode(files["skill.json"]),
    );
  } catch {
    throw new Error("skill.json must contain valid UTF-8 JSON.");
  }
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("skill.json must contain an object.");
  }
  const record = value as Record<string, unknown>;
  if (
    (record.formatVersion !== 1 && record.formatVersion !== 2) ||
    !Array.isArray(record.files)
  ) {
    throw new Error("skill.json must use Skillplane bundle format version 1 or 2.");
  }
  if (record.formatVersion === 2) {
    const entrypoints = record.entrypoints as {
      execute?: unknown;
      verify?: unknown;
    } | null;
    const verification = record.verification as {
      claims?: unknown;
      blocking?: unknown;
    } | null;
    if (
      entrypoints?.execute !== "SKILL.md" ||
      !Array.isArray(record.dependencies) ||
      record.dependencies.length > 32 ||
      record.dependencies.some((d) => !validDependency(d)) ||
      (entrypoints.verify !== undefined &&
        entrypoints.verify !== "verification/VERIFY.md") ||
      Boolean(entrypoints.verify) !== Boolean(verification) ||
      (verification &&
        (verification.claims !== "verification/claims.json" ||
          typeof verification.blocking !== "boolean")) ||
      (entrypoints.verify &&
        (!Object.hasOwn(files, "verification/VERIFY.md") ||
          !Object.hasOwn(files, "verification/claims.json")))
    )
      throw new Error("Invalid version 2 composition or verification manifest.");
  }
  const tags = Array.isArray(record.tags)
    ? record.tags.filter((tag): tag is string => typeof tag === "string")
    : [];
  return {
    formatVersion: record.formatVersion,
    name: requiredString(record.name, "Skill name", 160),
    slug: requiredString(record.slug, "Skill slug", 120),
    description: typeof record.description === "string" ? record.description : "",
    tags,
    fileCount: Object.keys(files).length,
  };
}

export function filesFromBundle(bytes: Uint8Array): ReadonlyMap<string, Uint8Array> {
  let files: Unzipped;
  try {
    files = unzipSync(bytes);
  } catch {
    throw new Error("The stored skill bundle could not be read.");
  }
  return new Map(
    Object.entries(files).map(([path, contents]) => [path, contents] as const),
  );
}

export function bytesToBase64(bytes: Uint8Array): string {
  const parts: string[] = [];
  const chunkSize = 32_768;
  for (let offset = 0; offset < bytes.length; offset += chunkSize) {
    const chunk = bytes.subarray(offset, offset + chunkSize);
    parts.push(String.fromCharCode(...chunk));
  }
  return btoa(parts.join(""));
}

export function markdownFiles(markdown: string): ReadonlyMap<string, Uint8Array> {
  return new Map([["SKILL.md", strToU8(markdown)]]);
}
