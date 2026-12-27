import { createHash } from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  gitSourceConfig,
  PublicGitHubSourceProvider,
} from "../../domain/src/git-source-provider.js";
import {
  commitDirectory,
  gitRepositoryGitHubFetcher,
} from "../../testing/src/git-directory.js";
import {
  canonicalizeBundleFiles,
  serializeWorkspaceRepository,
  WorkspaceRepositoryError,
  type WorkspaceRepositorySkill,
} from "@skillplane/storage";
import {
  CloudWorkspaceProvider,
  LocalStore,
  LocalWorkspaceProvider,
  Runtime,
  RuntimeError,
  workspaceRepository,
  writeWorkspaceRepository,
  type CloudTransport,
  type CreateRequest,
  type WorkspaceProvider,
} from "./index.js";
import { main } from "./cli.js";

const stores: LocalStore[] = [];
afterEach(() => {
  for (const store of stores.splice(0)) store.close();
});
function root(): string {
  return realpathSync(mkdtempSync(join(tmpdir(), "skillplane-git-export-")));
}
const sha256 = (text: string) => createHash("sha256").update(text).digest("hex");
const learning = {
  summary: "Clarify the checklist",
  observation: "Reviewers skipped tests",
  rationale: "Explicit steps",
  confidence: "high",
  evidence: [],
  evidenceUnavailableReason: "Editorial update",
  validation: [],
  validationNotRunReason: "No executable change",
} as const;
const review: CreateRequest = {
  slug: "review",
  name: "Review",
  description: "Review changes carefully",
  tags: ["quality"],
  visibility: "private",
  instructions: "Read the changes and explain problems.",
  assets: [{ path: "references/checklist.md", content: "- Tests\r\n- Docs\r\n" }],
  idempotencyKey: "create-review",
};

// A local workspace with a republished skill, a pending draft, a plain skill and
// an instructions document, created through the CLI's own project setup.
async function workspace() {
  const base = root();
  const state = join(base, "state");
  const project = join(base, "project");
  mkdirSync(project);
  const store = new LocalStore(state);
  stores.push(store);
  const context = new Runtime(store).setup(project, "Personal", []);
  const provider = new LocalWorkspaceProvider(store, context.primary.id);
  const created = await provider.create(review);
  const amended = await provider.amend({
    skillId: created.skillId,
    baseVersionId: created.versionId,
    proposedBump: "minor",
    idempotencyKey: "amend-review",
    changes: [
      {
        operation: "replace",
        path: "SKILL.md",
        expectedSha256: sha256(
          new TextDecoder().decode(
            (await provider.retrieve(created.skillId)).bundle.files.get("SKILL.md"),
          ),
        ),
        content: "# Review\n\nRun the checklist first.\n",
      },
    ],
    learning,
  });
  const [candidate] = (await provider.candidates(created.skillId)) as {
    expectedUpdatedAt: string;
  }[];
  await provider.decide(
    created.skillId,
    amended.versionId,
    candidate?.expectedUpdatedAt ?? "",
    true,
    "Clearer",
    "approve-review",
  );
  const published = await provider.retrieve(created.skillId);
  await provider.amend({
    skillId: created.skillId,
    baseVersionId: amended.versionId,
    proposedBump: "patch",
    idempotencyKey: "draft-review",
    changes: [
      {
        operation: "replace",
        path: "SKILL.md",
        expectedSha256: sha256("# Review\n\nRun the checklist first.\n"),
        content: "# Review\n\nUNPUBLISHED DRAFT TEXT\n",
      },
    ],
    learning,
  });
  const plain = await provider.create({
    ...review,
    slug: "deploy",
    name: "Deploy",
    tags: [],
    assets: [],
    instructions: "Ship it.",
    idempotencyKey: "create-deploy",
  });
  await provider.create({
    ...review,
    kind: "instructions",
    slug: "repository-agents",
    name: "Repository agents",
    assets: [],
    instructions: "# Agents\n",
    idempotencyKey: "create-agents",
  });
  return { base, state, project, provider, published, plain };
}

async function cli(...args: string[]) {
  const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
  try {
    await main(args);
    return JSON.parse(String(log.mock.calls[0]?.[0])) as Record<string, unknown>;
  } finally {
    log.mockRestore();
  }
}

/** Commits a directory with Git and imports the commit as a Git source would. */
function snapshot(directory: string, options?: { globalConfig?: string }) {
  commitDirectory(directory, options);
  return new PublicGitHubSourceProvider(gitRepositoryGitHubFetcher(directory)).snapshot(
    gitSourceConfig({ repositoryUrl: "https://github.com/acme/skills" }),
  );
}

async function publishedWith(
  slug: string,
  extra: Record<string, string>,
): Promise<WorkspaceRepositorySkill> {
  const bundle = await canonicalizeBundleFiles({
    skill: {
      formatVersion: 1,
      entrypoint: "SKILL.md",
      name: slug,
      slug,
      description: "Exported workflow",
      tags: [],
    },
    files: new Map(
      Object.entries({ "SKILL.md": `# ${slug}\n`, ...extra }).map(([path, text]) => [
        path,
        new TextEncoder().encode(text),
      ]),
    ),
  });
  return {
    id: `skill:${slug}`,
    slug,
    visibility: "private",
    semanticVersion: "1.0.0",
    digest: bundle.digest,
    bundle,
  };
}

function files(directory: string, prefix = ""): string[] {
  return readdirSync(join(directory, prefix), { withFileTypes: true })
    .flatMap((entry) =>
      entry.isDirectory()
        ? files(directory, `${prefix}${entry.name}/`)
        : [`${prefix}${entry.name}`],
    )
    .sort();
}

describe("skillplane export --git", () => {
  it("writes current published skills that the Git source importer reads back to their digests", async () => {
    const { base, state, project, provider, published, plain } = await workspace();
    const out = join(base, "repository");
    const result = await cli(
      "export",
      "--git",
      out,
      "--home",
      state,
      "--project",
      project,
    );
    expect(result).toMatchObject({ exported: true, directory: out });
    expect(files(out)).toEqual([
      ".gitattributes",
      "skillplane.workspace.json",
      "skills/deploy/SKILL.md",
      "skills/deploy/skill.json",
      "skills/review/SKILL.md",
      "skills/review/references/checklist.md",
      "skills/review/skill.json",
    ]);
    expect(result.files).toBe(7);
    const manifest = JSON.parse(
      readFileSync(join(out, "skillplane.workspace.json"), "utf8"),
    ) as { skills: Record<string, unknown>[] };
    expect(manifest.skills).toEqual([
      {
        digest: (await provider.retrieve(plain.skillId)).bundle.digest,
        id: plain.skillId,
        path: "skills/deploy",
        semanticVersion: "1.0.0",
        slug: "deploy",
        tags: [],
        visibility: "private",
      },
      {
        digest: published.bundle.digest,
        id: published.skill.id,
        path: "skills/review",
        semanticVersion: "1.1.0",
        slug: "review",
        tags: ["quality"],
        visibility: "private",
      },
    ]);
    // The pending draft and the instructions document are never exported.
    const text = files(out)
      .map((path) => readFileSync(join(out, path), "utf8"))
      .join("\n");
    expect(text).not.toContain("UNPUBLISHED DRAFT TEXT");
    expect(text).not.toContain("repository-agents");
    expect(readFileSync(join(out, "skills/review/SKILL.md"), "utf8")).toBe(
      "# Review\n\nRun the checklist first.\n",
    );

    // CRLF bytes are exported as published, and the root .gitattributes
    // keeps Git from converting them even under core.autocrlf=true.
    expect(
      readFileSync(join(out, "skills/review/references/checklist.md"), "utf8"),
    ).toBe("- Tests\r\n- Docs\r\n");
    // After a Git commit, SKI-12 discovery and canonicalization reproduce
    // every published digest.
    expect(
      (await snapshot(out)).skills.map((s) => ({
        path: s.path,
        error: s.error,
        digest: s.bundle?.digest,
      })),
    ).toEqual(
      manifest.skills.map((s) => ({ path: s.path, error: null, digest: s.digest })),
    );
  });

  it("re-exports byte-identical trees in every time zone", async () => {
    const { base, provider } = await workspace();
    const original = process.env.TZ;
    const trees: ReadonlyMap<string, Uint8Array>[] = [];
    try {
      for (const zone of ["UTC", "Asia/Kolkata", "America/Los_Angeles"]) {
        process.env.TZ = zone;
        trees.push(await workspaceRepository(provider));
      }
    } finally {
      if (original === undefined) delete process.env.TZ;
      else process.env.TZ = original;
    }
    for (const tree of trees.slice(1)) expect(tree).toEqual(trees[0]);
    const first = join(base, "first"),
      second = join(base, "second");
    writeWorkspaceRepository(first, trees[0] ?? new Map(), false);
    writeWorkspaceRepository(second, trees[1] ?? new Map(), false);
    expect(files(second)).toEqual(files(first));
    for (const path of files(first))
      expect(readFileSync(join(second, path))).toEqual(readFileSync(join(first, path)));
  });

  it("refuses non-empty directories unless forced, then replaces only the layout's entries", async () => {
    const { base, provider } = await workspace();
    const tree = await workspaceRepository(provider);
    const out = join(base, "clone");
    mkdirSync(join(out, ".git"), { recursive: true });
    writeFileSync(join(out, ".git", "HEAD"), "ref: refs/heads/main\n");
    // A repository holding only .git is still empty for export purposes.
    writeWorkspaceRepository(out, tree, false);
    expect(() => writeWorkspaceRepository(out, tree, false)).toThrow(
      expect.objectContaining({ code: "EXPORT_EXISTS" }),
    );
    writeFileSync(join(out, "README.md"), "Team skills\n");
    mkdirSync(join(out, "skills", "removed"), { recursive: true });
    writeFileSync(join(out, "skills", "removed", "SKILL.md"), "# Stale\n");
    writeFileSync(join(out, "skills", "review", "SKILL.md"), "# Locally edited\n");
    writeWorkspaceRepository(out, tree, true);
    expect(files(out)).toEqual([
      ".git/HEAD",
      ".gitattributes",
      "README.md",
      "skillplane.workspace.json",
      ...[...tree.keys()].filter((path) => path.startsWith("skills/")),
    ]);
    expect(readFileSync(join(out, "skills", "review", "SKILL.md"))).toEqual(
      Buffer.from(tree.get("skills/review/SKILL.md") ?? new Uint8Array()),
    );

    const file = join(base, "file");
    writeFileSync(file, "not a directory");
    expect(() => writeWorkspaceRepository(file, tree, true)).toThrow(
      expect.objectContaining({ code: "EXPORT_TARGET_INVALID" }),
    );
    const link = join(base, "link");
    symlinkSync(out, link);
    expect(() => writeWorkspaceRepository(link, tree, true)).toThrow(
      expect.objectContaining({ code: "EXPORT_TARGET_INVALID" }),
    );
    // Ancestors may be symbolic links, as /tmp is on macOS, and a shared clone
    // may be group-writable; only the target itself must be a real directory.
    const linked = join(base, "linked");
    symlinkSync(base, linked);
    writeWorkspaceRepository(join(linked, "nested", "export"), tree, false);
    expect(files(join(base, "nested", "export"))).toEqual([...tree.keys()]);
    const shared = join(base, "shared");
    mkdirSync(shared);
    chmodSync(shared, 0o775);
    writeWorkspaceRepository(shared, tree, false);
    expect(files(shared)).toEqual([...tree.keys()]);
  });

  it("leaves an existing export untouched when a tree cannot be written", async () => {
    const { base, provider } = await workspace();
    const tree = await workspaceRepository(provider);
    const out = join(base, "clone");
    writeWorkspaceRepository(out, tree, false);
    writeFileSync(join(out, "README.md"), "Team skills\n");
    const before = files(out).map((path) => [path, readFileSync(join(out, path))]);
    const extend = (entries: Record<string, string>) =>
      new Map([
        ...tree,
        ...Object.entries(entries).map(
          ([path, text]) => [path, new TextEncoder().encode(text)] as const,
        ),
      ]);
    const cases: [Map<string, Uint8Array>, string][] = [
      [
        extend({ "skills/x/assets/a": "file", "skills/x/assets/a/b.txt": "child" }),
        "EXPORT_INVALID",
      ],
      [extend({ "skills/x/A/b": "x", "skills/x/a/c": "y" }), "EXPORT_INVALID"],
      [extend({ "README.md": "Replaced\n" }), "EXPORT_INVALID"],
      [extend({ "skills/../escape": "x" }), "EXPORT_INVALID"],
      // Valid paths whose write fails part way through, after other files
      // were already staged.
      [extend({ [`skills/zz/${"a".repeat(300)}`]: "x" }), "EXPORT_WRITE_FAILED"],
    ];
    for (const [input, code] of cases) {
      expect(() => writeWorkspaceRepository(out, input, true)).toThrow(
        expect.objectContaining({ code }),
      );
      expect(files(out).map((path) => [path, readFileSync(join(out, path))])).toEqual(
        before,
      );
    }
  });

  it("refuses paths Windows cannot write only on Windows, before touching the target", async () => {
    const { base, provider } = await workspace();
    const tree = await workspaceRepository(provider);
    const cases = [
      ["x", "skills/x/assets/report.txt:notes"],
      ["con", "skills/con/SKILL.md"],
      ["x", "skills/x/assets/aux.txt"],
    ] as const;
    const occupied = join(base, "occupied");
    mkdirSync(occupied);
    writeFileSync(join(occupied, "README.md"), "x");
    for (const [index, [slug, path]] of cases.entries()) {
      const input = new Map([...tree, [path, new TextEncoder().encode("x")]]);
      const out = join(base, `windows-${String(index)}`);
      expect(() => writeWorkspaceRepository(out, input, false, "win32")).toThrow(
        expect.objectContaining({
          code: "EXPORT_INVALID",
          message: `Skill ${slug} cannot be exported because Windows cannot write ${path}`,
        }),
      );
      expect(existsSync(out)).toBe(false);
      // The occupied target is refused only after the tree is accepted, so
      // this holds on a host whose file system cannot store these names.
      expect(() => writeWorkspaceRepository(occupied, input, false, "linux")).toThrow(
        expect.objectContaining({ code: "EXPORT_EXISTS" }),
      );
    }
    const out = join(base, "windows-writable");
    writeWorkspaceRepository(out, tree, false, "win32");
    expect(files(out)).toEqual([...tree.keys()]);
  });

  it("refuses directories Windows would merge, before touching the target", async () => {
    const { base, provider } = await workspace();
    const input = new Map([
      ...(await workspaceRepository(provider)),
      ["skills/x/assets/\u03c3/a.txt", new TextEncoder().encode("a")] as const,
      ["skills/x/assets/\u03c2/b.txt", new TextEncoder().encode("b")] as const,
    ]);
    const out = join(base, "windows-merged");
    expect(() => writeWorkspaceRepository(out, input, false, "win32")).toThrow(
      expect.objectContaining({
        code: "EXPORT_INVALID",
        message:
          "Export cannot be written because skills/x/assets/\u03c3 and skills/x/assets/\u03c2 differ only by case or Unicode normalization",
      }),
    );
    expect(existsSync(out)).toBe(false);
    const occupied = join(base, "occupied");
    mkdirSync(occupied);
    writeFileSync(join(occupied, "README.md"), "x");
    expect(() => writeWorkspaceRepository(occupied, input, false, "linux")).toThrow(
      expect.objectContaining({ code: "EXPORT_EXISTS" }),
    );
  });

  it("rejects sigma directory collisions in macOS preflight and accepts them in Linux preflight", () => {
    const parent = "skills/x/assets";
    const input = new Map([
      [`${parent}/\u03c3/a.txt`, new Uint8Array()],
      [`${parent}/\u03c2/b.txt`, new Uint8Array()],
    ]);
    const base = root();
    const out = join(base, "macos-merged");
    expect(() => writeWorkspaceRepository(out, input, false, "darwin")).toThrow(
      expect.objectContaining({
        code: "EXPORT_INVALID",
        message: `Export cannot be written because ${parent}/\u03c3 and ${parent}/\u03c2 differ only by case or Unicode normalization`,
      }),
    );
    expect(existsSync(out)).toBe(false);
    // Reaching the occupied-target check shows Linux preflight accepted the
    // paths even when the host file system would merge them during staging.
    writeFileSync(join(base, "README.md"), "Existing file\n");
    expect(() => writeWorkspaceRepository(base, input, false, "linux")).toThrow(
      expect.objectContaining({ code: "EXPORT_EXISTS" }),
    );
  });

  it("names both spellings when a file collides with a directory on Windows", () => {
    const file = "skills/x/assets/\u03c3";
    const directory = "skills/x/assets/\u03c2";
    const input = new Map([
      [file, new Uint8Array()],
      [`${directory}/b.txt`, new Uint8Array()],
    ]);
    const out = join(root(), "windows-file-directory");
    expect(() => writeWorkspaceRepository(out, input, false, "win32")).toThrow(
      expect.objectContaining({
        code: "EXPORT_INVALID",
        message: `Export cannot be written because file ${file} and directory ${directory} collide by case or Unicode normalization`,
      }),
    );
    expect(existsSync(out)).toBe(false);
  });

  it("refuses to export skills that would not read back unchanged through Git and the importer", async () => {
    // Every fixture is committed to its own repository with real Git, which
    // can exceed the default timeout when the whole suite runs in parallel.
    // Built at run time so the fixture is not itself a credential-shaped literal.
    const accessKey = ["AKIA", "IOSFODNN7EXAMPLE"].join("");
    const assets = (count: number) =>
      Object.fromEntries(
        Array.from({ length: count }, (_, index) => [
          `assets/${String(index)}.txt`,
          `${String(index)}\n`,
        ]),
      );
    const rejected = [
      await publishedWith("nested", { "templates/SKILL.md": "# Template\n" }),
      await publishedWith("skill-md-directory", {
        "templates/SKILL.md/example.txt": "Example\n",
      }),
      await publishedWith("credential", { "references/env.md": `${accessKey}\n` }),
      await publishedWith("too-many-files", assets(196)),
      // Git itself would drop or rewrite files of these skills when committed.
      await publishedWith("ignored", {
        "assets/.gitignore": "*.txt\n",
        "assets/a.txt": "kept only on disk\n",
      }),
      await publishedWith("converted", {
        "assets/.gitattributes": "* text\n",
        "assets/crlf.txt": "one\r\ntwo\r\n",
      }),
      await publishedWith("nested-git", {
        "assets/.git/HEAD": "ref: refs/heads/main\n",
      }),
    ];
    for (const skill of rejected) {
      // Committed with Git and imported, the directory is invalid or reads
      // back to another digest ...
      const directory = root();
      for (const [path, bytes] of skill.bundle.files) {
        const target = join(directory, "skills", skill.bundle.skill.slug, path);
        mkdirSync(join(target, ".."), { recursive: true });
        writeFileSync(target, bytes);
      }
      const read = (await snapshot(directory)).skills.find(
        (s) => s.path === `skills/${skill.bundle.skill.slug}`,
      );
      expect(read).toBeDefined();
      expect(read?.bundle?.digest).not.toBe(skill.digest);
      // ... so the serializer refuses to export it.
      await expect(serializeWorkspaceRepository([skill])).rejects.toBeInstanceOf(
        WorkspaceRepositoryError,
      );
    }
    // A skill at the distinct-file limit exports and reads back to its digest.
    const boundary = await publishedWith("boundary", assets(195));
    const out = join(root(), "repository");
    writeWorkspaceRepository(
      out,
      await serializeWorkspaceRepository([boundary]),
      false,
    );
    expect((await snapshot(out)).skills).toEqual([
      expect.objectContaining({
        path: "skills/boundary",
        error: null,
        bundle: expect.objectContaining({ digest: boundary.digest }),
      }),
    ]);
  }, 30_000);

  it("keeps exported bytes when the user's global Git attributes would rewrite them", async () => {
    // A global attributes file expands $Id$ in Markdown and runs a clean
    // filter on text files; the exported .gitattributes must unset both.
    const config = root();
    const attributes = join(config, "attributes");
    writeFileSync(attributes, "*.md ident\n*.txt filter=upper\n");
    const globalConfig = join(config, "gitconfig");
    writeFileSync(
      globalConfig,
      `[core]\n\tattributesFile = ${attributes}\n[filter "upper"]\n\tclean = tr a-z A-Z\n\tsmudge = cat\n`,
    );
    const skill = await publishedWith("attributes", {
      "references/notes.md": "$Id: published literal $\n",
      "assets/data.txt": "lowercase data\n",
    });
    // Without the exported .gitattributes, Git rewrites both files ...
    const raw = root();
    for (const [path, bytes] of skill.bundle.files) {
      const target = join(raw, "skills", "attributes", path);
      mkdirSync(join(target, ".."), { recursive: true });
      writeFileSync(target, bytes);
    }
    const rewritten = (await snapshot(raw, { globalConfig })).skills[0]?.bundle;
    expect(rewritten?.files.get("references/notes.md")).toEqual(
      new TextEncoder().encode("$Id$\n"),
    );
    expect(rewritten?.files.get("assets/data.txt")).toEqual(
      new TextEncoder().encode("LOWERCASE DATA\n"),
    );
    // ... but the export commits every file as published.
    const out = join(root(), "repository");
    writeWorkspaceRepository(out, await serializeWorkspaceRepository([skill]), false);
    const read = (await snapshot(out, { globalConfig })).skills;
    expect(read.map((s) => [s.path, s.error, s.bundle?.digest])).toEqual([
      ["skills/attributes", null, skill.digest],
    ]);
    expect(read[0]?.bundle?.files).toEqual(skill.bundle.files);
  });

  it("exports repository trees up to the importer's entry limit and refuses larger ones", async () => {
    // Repeated contents keep each skill within its own limits, so only the
    // repository-wide tree entry count is at stake.
    const repeated = (count: number) =>
      Object.fromEntries(
        Array.from({ length: count }, (_, index) => [
          `assets/${String(index)}.txt`,
          "same\n",
        ]),
      );
    const large: WorkspaceRepositorySkill[] = [];
    for (let index = 0; index < 10; index += 1)
      large.push(await publishedWith(`large-${String(index)}`, repeated(900)));
    const atLimit = [...large, await publishedWith("last", repeated(953))];
    const out = join(root(), "repository");
    writeWorkspaceRepository(out, await serializeWorkspaceRepository(atLimit), false);
    const read = await snapshot(out);
    expect(read.skills.map((s) => [s.path, s.error, s.bundle?.digest]).sort()).toEqual(
      atLimit.map((s) => [`skills/${s.slug}`, null, s.digest]).sort(),
    );
    // One more file is a tree the importer refuses before choosing any path,
    // so the serializer refuses it as well.
    const overLimit = [...large, await publishedWith("last", repeated(954))];
    writeFileSync(join(out, "skills", "last", "assets", "953.txt"), "same\n");
    await expect(snapshot(out)).rejects.toThrow("too large");
    await expect(serializeWorkspaceRepository(overLimit)).rejects.toThrow(
      "10001 Git entries",
    );
  }, 60_000);

  it("exports more skills than one source imports, and each skill path still imports", async () => {
    // The shared workspace publishes two skills; 31 more pass the importer's
    // limit of 32 skills per source, which the export itself does not apply.
    const { base, state, project, provider } = await workspace();
    for (let index = 1; index <= 31; index += 1) {
      const slug = `skill-${String(index).padStart(2, "0")}`;
      await provider.create({
        ...review,
        slug,
        name: slug,
        assets: [],
        instructions: `Follow workflow ${String(index)}.`,
        idempotencyKey: `create-${slug}`,
      });
    }
    const out = join(base, "repository");
    expect(
      await cli("export", "--git", out, "--home", state, "--project", project),
    ).toMatchObject({ exported: true, directory: out });
    const { skills } = JSON.parse(
      readFileSync(join(out, "skillplane.workspace.json"), "utf8"),
    ) as { skills: { path: string; slug: string; digest: string }[] };
    expect(skills).toHaveLength(33);

    // A source for the whole repository is refused ...
    await expect(snapshot(out)).rejects.toThrow(
      "Import at most 32 skills per source; choose a specific path",
    );
    // ... while a source for one exported directory reads back that skill alone,
    // wherever it sorts, including the 33rd.
    const importer = new PublicGitHubSourceProvider(gitRepositoryGitHubFetcher(out));
    const bySlug = [...skills].sort((a, b) => (a.slug < b.slug ? -1 : 1));
    const chosen = [bySlug[0], bySlug[16], bySlug[32]];
    expect(chosen.map((s) => s?.path)).toEqual([
      "skills/deploy",
      "skills/skill-15",
      "skills/skill-31",
    ]);
    for (const skill of chosen) {
      const read = await importer.snapshot(
        gitSourceConfig({
          repositoryUrl: "https://github.com/acme/skills",
          path: skill?.path,
        }),
      );
      expect(read.skills.map((s) => [s.path, s.error, s.bundle?.digest])).toEqual([
        [skill?.path, null, skill?.digest],
      ]);
    }
  }, 30_000);

  it("validates arguments and writes nothing when a skill changes during export", async () => {
    const { base, state, project, provider } = await workspace();
    const run = (...args: string[]) =>
      main([...args, "--home", state, "--project", project]);
    await expect(
      run("export", "--git", join(base, "x"), "skill:extra"),
    ).rejects.toThrow(RuntimeError);
    await expect(run("export", "--force", "skill:1", join(base, "y"))).rejects.toThrow(
      RuntimeError,
    );
    await expect(run("list", "--git", join(base, "z"))).rejects.toThrow(RuntimeError);
    await expect(run("export", "--git")).rejects.toMatchObject({
      code: "ARGUMENT_REQUIRED",
    });
    for (const path of ["x", "y", "z"])
      expect(existsSync(join(base, path))).toBe(false);

    const racing: WorkspaceProvider = Object.assign(Object.create(provider) as object, {
      retrieve: async (id: string) => {
        const snapshot = await provider.retrieve(id);
        return {
          ...snapshot,
          version: { ...snapshot.version, id: "skill-version:new" },
        };
      },
    }) as WorkspaceProvider;
    await expect(workspaceRepository(racing)).rejects.toMatchObject({
      code: "EXPORT_STATE_CHANGED",
    });
    // A skill published while the listing was read is caught by listing again.
    let listings = 0;
    const growing: WorkspaceProvider = Object.assign(
      Object.create(provider) as object,
      {
        publishedSkills: async () => {
          const listed = await provider.publishedSkills();
          return listings++ === 0 ? listed.slice(1) : listed;
        },
      },
    ) as WorkspaceProvider;
    await expect(workspaceRepository(growing)).rejects.toMatchObject({
      code: "EXPORT_STATE_CHANGED",
    });

    // A published skill the importer would reject fails the export before
    // anything is written.
    await provider.create({
      ...review,
      slug: "nested",
      name: "Nested",
      assets: [{ path: "templates/SKILL.md", content: "# Template\n" }],
      idempotencyKey: "create-nested",
    });
    await expect(run("export", "--git", join(base, "nested"))).rejects.toMatchObject({
      code: "EXPORT_INVALID",
      message: expect.stringContaining("nested skill root"),
    });
    expect(existsSync(join(base, "nested"))).toBe(false);
  });

  it("selects active cloud skills with a published version in every visibility", async () => {
    const listed = (
      id: string,
      visibility: string,
      currentVersion: { id: string; semanticVersion: string } | null,
      archivedAt: string | null = null,
    ) => ({
      id,
      workspaceId: "workspace:1",
      workspaceSlug: "work",
      slug: id.replace("skill:", ""),
      name: id,
      summary: "",
      tags: [],
      visibility,
      currentVersion,
      archivedAt,
      updatedAt: "2026-01-01T00:00:00.000Z",
    });
    const args: Record<string, unknown>[] = [];
    const transport: CloudTransport = {
      call: (name, input) => {
        args.push(input);
        if (name !== "skills_list") throw new Error(`Unexpected ${name}`);
        return Promise.resolve({
          requestId: "request",
          workspace: {
            id: "workspace:1",
            slug: "work",
            name: "Work",
            kind: "personal",
          },
          skills: [
            listed("skill:private", "private", { id: "v:1", semanticVersion: "1.0.0" }),
            listed("skill:shared", "workspace", {
              id: "v:2",
              semanticVersion: "2.0.0",
            }),
            listed("skill:public", "public", { id: "v:3", semanticVersion: "1.2.0" }),
            listed("skill:unpublished", "private", null),
            listed(
              "skill:archived",
              "public",
              { id: "v:4", semanticVersion: "1.0.0" },
              "2026-01-02T00:00:00.000Z",
            ),
          ],
          nextCursor: null,
        });
      },
      download: () => Promise.reject(new Error("No download expected")),
    };
    const cloud = new CloudWorkspaceProvider(
      {
        provider: "cloud",
        profile: "work",
        endpoint: "https://mcp.example.com/mcp",
        id: "workspace:1",
      },
      transport,
    );
    expect(await cloud.publishedSkills()).toEqual([
      { id: "skill:private", slug: "private", versionId: "v:1", visibility: "private" },
      { id: "skill:shared", slug: "shared", versionId: "v:2", visibility: "workspace" },
      { id: "skill:public", slug: "public", versionId: "v:3", visibility: "public" },
    ]);
    // Only skills are listed; instructions documents need an explicit kind.
    expect(args[0]).not.toHaveProperty("kind");
  });
});
