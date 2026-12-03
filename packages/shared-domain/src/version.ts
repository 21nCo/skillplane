import { DomainError } from "./errors.js";

export const SEMANTIC_BUMPS = ["patch", "minor", "major"] as const;
export type SemanticBump = (typeof SEMANTIC_BUMPS)[number];

export function nextSemanticVersion(current: string, bump: SemanticBump): string {
  const match = /^(\d+)\.(\d+)\.(\d+)(?:[-+].*)?$/.exec(current);
  if (!match) {
    throw new DomainError(
      "SKILL_PUBLISH_CONFLICT",
      "The current semantic version cannot be advanced",
      409,
    );
  }
  let major = Number(match[1]);
  let minor = Number(match[2]);
  let patch = Number(match[3]);
  if (![major, minor, patch].every(Number.isSafeInteger)) {
    throw new DomainError(
      "SKILL_PUBLISH_CONFLICT",
      "The current semantic version cannot be advanced",
      409,
    );
  }
  if (bump === "major") {
    major += 1;
    minor = 0;
    patch = 0;
  } else if (bump === "minor") {
    minor += 1;
    patch = 0;
  } else {
    patch += 1;
  }
  return `${String(major)}.${String(minor)}.${String(patch)}`;
}
