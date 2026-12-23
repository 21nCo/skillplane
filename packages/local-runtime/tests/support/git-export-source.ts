import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { onTestFinished } from "vitest";
import {
  serializeWorkspaceRepository,
  type WorkspaceRepositorySkill,
} from "@skillplane/storage";
import {
  gitSourceConfig,
  PublicGitHubSourceProvider,
} from "../../../domain/src/git-source-provider.js";
import {
  commitDirectory,
  gitRepositoryGitHubFetcher,
} from "../../../testing/src/git-directory.js";
import { writeWorkspaceRepository } from "../../src/index.js";

/**
 * Exports and commits the skills to a directory that lasts for the current test.
 * The returned function imports the commit as a Git source would, whole or for one
 * skill path, and gives each skill's path, error and digest.
 */
export async function exported(
  skills: readonly WorkspaceRepositorySkill[],
  wrapFetcher: (github: typeof fetch) => typeof fetch = (github) => github,
) {
  const directory = realpathSync(mkdtempSync(join(tmpdir(), "skillplane-git-limit-")));
  onTestFinished(() => {
    rmSync(directory, { recursive: true, force: true });
  });
  writeWorkspaceRepository(
    directory,
    await serializeWorkspaceRepository(skills),
    false,
  );
  commitDirectory(directory);
  const importer = new PublicGitHubSourceProvider(
    wrapFetcher(gitRepositoryGitHubFetcher(directory)),
  );
  return async (path?: string) => {
    const { skills: read } = await importer.snapshot(
      gitSourceConfig({ repositoryUrl: "https://github.com/acme/skills", path }),
    );
    return read.map((skill) => [skill.path, skill.error, skill.bundle?.digest]);
  };
}
