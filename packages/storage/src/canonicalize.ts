import { zipSync, type Zippable } from "fflate";
import {
  bundleKind,
  canonicalSkillJson,
  stableJson,
  type BundleJsonIdentity,
  type BundleManifest,
  type CanonicalBundle,
  type SkillFileManifestEntry,
} from "./manifest.js";
import {
  bundlePathCollisionKey,
  bytewisePathCompare,
  normalizeBundlePath,
} from "./paths.js";
import {
  BUNDLE_LIMITS,
  BundleValidationError,
  mediaTypeForPath,
  sha256Hex,
  validateBundleArchive,
} from "./validate.js";

// ZIP stores local calendar fields, not an instant. Preserve the original v1
// fixture bytes (05:30, generated in Asia/Kolkata) in every runtime timezone.
const CANONICAL_MTIME = "1980-01-01T05:30:00";
const LEGACY_SKILL_MTIME = "1980-01-01T00:00:00";
const REGULAR_FILE_MODE = 0o100644 << 16;
const encoder = new TextEncoder();

function packFiles(
  files: ReadonlyMap<string, Uint8Array>,
  mtime: typeof CANONICAL_MTIME | typeof LEGACY_SKILL_MTIME,
) {
  const paths = [...files.keys()].sort(bytewisePathCompare);
  const options = { attrs: REGULAR_FILE_MODE, level: 9, mtime, os: 3 } as const;
  const zippable: Zippable = {};
  for (const path of paths) {
    const content = files.get(path);
    if (content) zippable[path] = [content, options];
  }
  return { paths, bytes: zipSync(zippable, options) };
}

/**
 * Matches a freshly canonicalized, validated bundle to an immutable digest.
 * Only historical v1 skills also used midnight for every ZIP entry.
 */
export async function verifyBundleDigest(
  current: CanonicalBundle,
  expectedDigest: string,
): Promise<CanonicalBundle | undefined> {
  // canonicalizeBundle has already hashed the complete current archive.
  if (current.digest === expectedDigest) return current;
  if (current.skill.formatVersion !== 1 || bundleKind(current.skill) !== "skill")
    return undefined;

  const { bytes } = packFiles(current.files, LEGACY_SKILL_MTIME);
  const digest = `sha256:${await sha256Hex(bytes)}` as const;
  if (digest !== expectedDigest) return undefined;
  return {
    ...current,
    bytes,
    digest,
    manifest: { ...current.manifest, digest, byteSize: bytes.byteLength },
  };
}

/** Validates either artifact kind and repacks it with normalized metadata and stable ZIP ordering. */
export async function canonicalizeBundle(
  archiveBytes: Uint8Array,
): Promise<CanonicalBundle> {
  const validated = await validateBundleArchive(archiveBytes);
  const canonicalFiles = new Map(validated.files);
  const normalizedSkill = canonicalSkillJson({
    ...validated.skill,
    files: validated.fileManifest,
  });
  canonicalFiles.set("skill.json", encoder.encode(`${stableJson(normalizedSkill)}\n`));

  const { paths, bytes } = packFiles(canonicalFiles, CANONICAL_MTIME);
  if (bytes.byteLength > BUNDLE_LIMITS.compressedBytes) {
    throw new BundleValidationError(
      "SKILL_BUNDLE_TOO_LARGE",
      "Canonical bundle exceeds 10 MiB",
    );
  }
  const digestHex = await sha256Hex(bytes);
  const files: SkillFileManifestEntry[] = [];
  for (const path of paths) {
    const content = canonicalFiles.get(path);
    if (!content) continue;
    files.push({
      path,
      sha256: await sha256Hex(content),
      byteSize: content.byteLength,
      mediaType: mediaTypeForPath(path),
    });
  }
  const expandedByteSize = files.reduce((total, file) => total + file.byteSize, 0);
  const digest = `sha256:${digestHex}` as const;
  const manifest: BundleManifest = {
    formatVersion: normalizedSkill.formatVersion,
    digest,
    byteSize: bytes.byteLength,
    expandedByteSize,
    fileCount: files.length,
    files,
  };
  return {
    bytes,
    digest,
    manifest,
    skill: normalizedSkill,
    files: canonicalFiles,
  };
}

/**
 * Builds and validates a canonical bundle from an already-extracted file set.
 * The artifact identity determines whether a root `AGENTS.md` is allowed.
 * `skill.json` is regenerated from that identity and the resulting inventory
 * so file amendments preserve the artifact metadata.
 */
export async function canonicalizeBundleFiles(options: {
  readonly skill: BundleJsonIdentity;
  readonly files: ReadonlyMap<string, Uint8Array>;
}): Promise<CanonicalBundle> {
  const contentFiles = new Map<string, Uint8Array>();
  const collisionKeys = new Set<string>();
  const allowInstructionsEntrypoint = "kind" in options.skill;
  for (const [rawPath, rawContent] of options.files) {
    const path = normalizeBundlePath(rawPath, false, { allowInstructionsEntrypoint });
    if (path === "skill.json") continue;
    const collisionKey = bundlePathCollisionKey(path);
    if (collisionKeys.has(collisionKey)) {
      throw new BundleValidationError(
        "SKILL_PATH_DUPLICATE",
        "Bundle contains duplicate case-folded paths",
      );
    }
    collisionKeys.add(collisionKey);
    const content = new Uint8Array(rawContent.byteLength);
    content.set(rawContent);
    contentFiles.set(path, content);
  }
  const manifestFiles: SkillFileManifestEntry[] = [];
  for (const [path, content] of contentFiles) {
    manifestFiles.push({
      path,
      sha256: await sha256Hex(content),
      byteSize: content.byteLength,
      mediaType: mediaTypeForPath(path),
    });
  }
  manifestFiles.sort((left, right) => bytewisePathCompare(left.path, right.path));
  const skill = canonicalSkillJson({ ...options.skill, files: manifestFiles });
  const archiveFiles = new Map(contentFiles);
  archiveFiles.set("skill.json", encoder.encode(`${stableJson(skill)}\n`));
  return canonicalizeBundle(packFiles(archiveFiles, CANONICAL_MTIME).bytes);
}
