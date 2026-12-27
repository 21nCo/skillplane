const encoder = new TextEncoder();

const ROOT_FILES = new Set([
  "SKILL.md",
  "skill.json",
  "skill.lock.json",
  "LICENSE",
  "LICENSE.txt",
  "README.md",
]);
const OPTIONAL_ROOTS = new Set([
  "assets",
  "references",
  "scripts",
  "verification",
  "templates",
  "agents",
]);

export type BundlePathErrorCode =
  "SKILL_PATH_INVALID" | "SKILL_PATH_DUPLICATE" | "SKILL_LINK_INVALID";

export class BundlePathError extends Error {
  readonly code: BundlePathErrorCode;

  constructor(code: BundlePathErrorCode, message: string) {
    super(message);
    this.name = "BundlePathError";
    this.code = code;
  }
}

/** The single document of an instructions artifact; never a skill bundle path. */
export const INSTRUCTIONS_ENTRYPOINT = "AGENTS.md";

/**
 * Rejects a root AGENTS.md unless the caller opts in with
 * `allowInstructionsEntrypoint`. Callers that do not know the kind yet (archive
 * parsing, amendments) opt in, so they must reject a root AGENTS.md in a skill
 * once the kind is known.
 */
export function normalizeBundlePath(
  input: string,
  directory = false,
  options: { readonly allowInstructionsEntrypoint?: boolean } = {},
): string {
  if (!input || input.includes("\0") || input.includes("\\")) {
    throw new BundlePathError("SKILL_PATH_INVALID", "Bundle path is invalid");
  }
  const normalized = input.normalize("NFC");
  if (
    normalized.startsWith("/") ||
    /^[A-Za-z]:/.test(normalized) ||
    normalized.startsWith("//")
  ) {
    throw new BundlePathError("SKILL_PATH_INVALID", "Absolute paths are forbidden");
  }

  const withoutDirectorySuffix =
    directory && normalized.endsWith("/") ? normalized.slice(0, -1) : normalized;
  const segments = withoutDirectorySuffix.split("/");
  if (
    segments.length === 0 ||
    segments.some(
      (segment) =>
        segment.length === 0 || segment === "." || segment === ".." || segment === "~",
    )
  ) {
    throw new BundlePathError(
      "SKILL_PATH_INVALID",
      "Empty and traversing path segments are forbidden",
    );
  }
  if (encoder.encode(withoutDirectorySuffix).byteLength > 240) {
    throw new BundlePathError("SKILL_PATH_INVALID", "Bundle path is too long");
  }

  const [root] = segments;
  if (
    (!directory &&
      segments.length === 1 &&
      !ROOT_FILES.has(withoutDirectorySuffix) &&
      !(
        options.allowInstructionsEntrypoint &&
        withoutDirectorySuffix === INSTRUCTIONS_ENTRYPOINT
      )) ||
    (segments.length > 1 && !OPTIONAL_ROOTS.has(root ?? "")) ||
    (directory && !OPTIONAL_ROOTS.has(root ?? ""))
  ) {
    throw new BundlePathError(
      "SKILL_PATH_INVALID",
      "Bundle path uses an unsupported top-level entry",
    );
  }
  if (!directory && OPTIONAL_ROOTS.has(withoutDirectorySuffix)) {
    throw new BundlePathError(
      "SKILL_PATH_INVALID",
      "Optional bundle roots must be directories",
    );
  }
  return withoutDirectorySuffix;
}

/** The key two paths share when they differ only by case or Unicode normalization. */
export function bundlePathCollisionKey(path: string): string {
  return path.normalize("NFC").toLowerCase();
}

/**
 * The key two paths share when Windows may store them under one name. NTFS
 * compares names by their uppercase forms, so sigma and final sigma are equal
 * there although their lowercase forms differ. Only single-unit mappings
 * count, since NTFS never expands a character such as sharp s.
 */
export function windowsPathCollisionKey(path: string): string {
  return Array.from(bundlePathCollisionKey(path), (character) => {
    const upper = character.toUpperCase();
    return upper.length === character.length ? upper : character;
  }).join("");
}

// LPT0 is included because Git for Windows refuses to add it.
// Windows ignores ASCII spaces after a device name, but no other whitespace.
const WINDOWS_DEVICE_NAME =
  /^(?:con|prn|aux|nul|conin\$|conout\$|com[1-9\u00b9\u00b2\u00b3]|lpt[0-9\u00b9\u00b2\u00b3]) *$/iu;

/**
 * Whether the Windows export rules reject a slash-separated path. A colon
 * names an alternate data stream of another file, and trailing dots and spaces
 * are dropped. To cover all Windows versions, the check conservatively refuses
 * device names with or without extensions.
 * Bundles may hold such paths; whether an export can write them depends on the
 * target file system.
 */
export function isWindowsUnwritablePath(path: string): boolean {
  return path.split("/").some(
    (segment) =>
      // eslint-disable-next-line no-control-regex -- Windows forbids control characters
      /[<>:"\\|?*\x00-\x1f]/u.test(segment) ||
      /[. ]$/u.test(segment) ||
      WINDOWS_DEVICE_NAME.test(segment.split(".")[0] ?? ""),
  );
}

/** Orders paths by their UTF-8 bytes, as Git does, independent of locale. */
export function bytewisePathCompare(left: string, right: string): number {
  const a = encoder.encode(left);
  const b = encoder.encode(right);
  const length = Math.min(a.length, b.length);
  for (let index = 0; index < length; index += 1) {
    const difference = (a[index] ?? 0) - (b[index] ?? 0);
    if (difference !== 0) return difference;
  }
  return a.length - b.length;
}

export function assertStorageIdentifier(value: string, label: string): string {
  if (!/^[A-Za-z0-9:_-]{1,160}$/.test(value)) {
    throw new BundlePathError(
      "SKILL_PATH_INVALID",
      `${label} is not safe for an object key`,
    );
  }
  return value;
}
