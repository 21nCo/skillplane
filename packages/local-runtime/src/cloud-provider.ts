import { accessToken } from "./oauth.js";
import type { UsageEvent } from "./analytics.js";
import { requireValue } from "./contracts.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import {
  StreamableHTTPClientTransport,
  StreamableHTTPError,
} from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { UnauthorizedError } from "@modelcontextprotocol/sdk/client/auth.js";
import {
  BUNDLE_LIMITS,
  bundleEntrypoint,
  bundleJsonSchema,
  bundleKind,
  canonicalizeBundleFiles,
  stableJson,
  verifyBundleDigest,
} from "@skillplane/storage";
import {
  mcpErrorSchema,
  skillRetrieveOutputSchema,
  skillAssetRetrieveOutputSchema,
  skillsListOutputSchema,
  skillVersionsListOutputSchema,
  skillCreateOutputSchema,
  skillAmendOutputSchema,
  skillCandidatesListOutputSchema,
  skillCandidateDecisionOutputSchema,
  skillUsageReportOutputSchema,
  versionSelectorSchema,
  amendmentPolicyDecisionSchema,
  skillAmendInputSchema,
  type CallerDeclaration,
  type SkillRetrieveInput,
  type SkillRetrieveOutput,
  type SkillsListOutput,
} from "@skillplane/mcp-schema";
import {
  assertSelectedVersion,
  workspaceKey,
  declaredCaller,
  CLIENT_NAME,
  CLIENT_VERSION,
  RuntimeError,
  type WorkspaceProvider,
  type WorkspaceRef,
  type SkillInfo,
  type PublishedSkill,
  type VersionInfo,
  type SelectedVersion,
  type Snapshot,
  type CreateRequest,
  type AmendRequest,
} from "./contracts.js";
import { type Profiles } from "./profiles.js";
import { hash } from "./files.js";
import { z } from "zod";
export interface CloudTransport {
  call(
    name: string,
    args: Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<unknown>;
  download(url: string, max: number, signal?: AbortSignal): Promise<Uint8Array>;
}

type RetrievedFile = SkillRetrieveOutput["files"][number];

export const folderAmendRequestSchema = skillAmendInputSchema
  .extend({ includeResult: z.literal(true).optional() })
  .strict();
export type FolderAmendRequest = z.infer<typeof folderAmendRequestSchema>;

const amendResultSchema = z.object({
  outcome: z.enum(["published", "waiting"]),
  message: z.string().min(1),
  versionId: skillAmendOutputSchema.shape.candidate.shape.id,
  semanticVersion: skillAmendOutputSchema.shape.candidate.shape.semanticVersion,
  reason: amendmentPolicyDecisionSchema.shape.reason,
  rule: z
    .object({
      source: z.enum(["skill", "workspace"]),
      index: z.number().int().nonnegative().nullable(),
    })
    .nullable(),
  limit: z
    .object({
      scope: z.enum(["skill", "workspace"]),
      used: z.number().int().nonnegative(),
      allowed: z.number().int().positive(),
      resetsAt: z.iso.datetime(),
    })
    .nullable(),
  reviewUrl: z.url({ protocol: /^https?$/ }).nullable(),
});
const amendOutputSchema = skillAmendOutputSchema
  .extend({
    result: amendResultSchema.optional(),
  })
  .strip();
export type FolderAmendAnswer = z.infer<typeof amendOutputSchema>;

export class McpReplyError extends RuntimeError {
  readonly details: z.infer<typeof mcpErrorSchema>["error"]["details"];
  readonly retryable: boolean;

  constructor(
    reply: Omit<z.infer<typeof mcpErrorSchema>["error"], "code" | "requestId"> & {
      code: string;
    },
    readonly argumentIssues?: z.infer<
      typeof invalidArgumentsSchema
    >["error"]["details"]["issues"],
  ) {
    super(reply.code, reply.message);
    this.details = reply.details;
    this.retryable = reply.retryable;
  }
}

export function verifyRetrievedFile(
  file: { sha256: string; byteSize: number },
  bytes: Uint8Array,
) {
  if (bytes.length !== file.byteSize || hash(bytes) !== file.sha256)
    throw new RuntimeError("DIGEST_MISMATCH");
}
// McpFn's invalid-arguments payload, as McpTransport reports it in text content
// or structured content of a CLOUD_REQUEST_REJECTED error.
const invalidArgumentsSchema = z.object({
  error: z.object({
    code: z.literal("MCPFN_INVALID_ARGUMENTS"),
    message: z.unknown().optional(),
    details: z
      .object({
        issues: z.array(
          z.object({
            keyword: z.string(),
            instancePath: z.string(),
            rejectedProperty: z.string().optional(),
          }),
        ),
      })
      .loose(),
  }),
});
const argumentFaultReplySchema = z.object({
  message: mcpErrorSchema.shape.error.shape.message,
  details: z.object({
    field: z.string().min(1).max(500),
    faults: z.string().min(1).max(16_384),
    faultCount: z.number().int().positive(),
  }),
});
const textContentSchema = z.array(
  z.object({ type: z.string(), text: z.string().optional() }),
);
function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}
function invalidArgumentReplies(value: unknown) {
  const content = textContentSchema.safeParse(value);
  const payloads = content.success
    ? content.data.flatMap((item) =>
        item.type === "text" && item.text !== undefined ? [parseJson(item.text)] : [],
      )
    : [value];
  return payloads.flatMap((payload) => {
    const parsed = invalidArgumentsSchema.safeParse(payload);
    return parsed.success ? [parsed.data.error] : [];
  });
}

function invalidArguments(error: unknown) {
  if (error instanceof McpReplyError && error.argumentIssues)
    return [error.argumentIssues];
  if (!(error instanceof RuntimeError) || error.code !== "CLOUD_REQUEST_REJECTED")
    return [];
  return invalidArgumentReplies(parseJson(error.message)).map(
    (reply) => reply.details.issues,
  );
}
/** True when the server's input schema rejected an undeclared top-level argument. */
export function rejectsArgument(error: unknown, property: string): boolean {
  const issues = invalidArguments(error).flat();
  const matches = (issue: (typeof issues)[number]) =>
    issue.keyword === "additionalProperties" &&
    (issue.instancePath === "/" || issue.instancePath === "") &&
    issue.rejectedProperty === property;
  return property === "includeResult"
    ? issues.length > 0 && issues.every(matches)
    : issues.some(matches);
}

export function isAmendArgumentRefusal(error: unknown): boolean {
  return invalidArguments(error).length > 0;
}
export class McpTransport implements CloudTransport {
  constructor(
    readonly endpoint: string,
    readonly token: () => Promise<string>,
  ) {}
  async call(
    name: string,
    args: Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<unknown> {
    const client = new Client({ name: CLIENT_NAME, version: CLIENT_VERSION });
    try {
      const token = await this.token();
      signal?.throwIfAborted();
      const request = signal ? { signal, timeout: 2_147_483_647 } : undefined;
      await client.connect(
        new StreamableHTTPClientTransport(new URL(this.endpoint), {
          requestInit: {
            headers: { Authorization: `Bearer ${token}` },
            signal: signal ?? AbortSignal.timeout(15000),
            redirect: "error",
          },
          ...(signal
            ? {
                fetch: (url: string | URL, init?: RequestInit) =>
                  fetch(url, {
                    ...init,
                    signal: init?.signal
                      ? AbortSignal.any([signal, init.signal])
                      : signal,
                  }),
              }
            : {}),
        }),
        request,
      );
      const result = await client.callTool(
        { name, arguments: args },
        undefined,
        request ?? { timeout: 15000 },
      );
      const redacted = (value: unknown): unknown =>
        name === "skill_amend" && token && value !== undefined
          ? parseJson(
              JSON.stringify(value, (_key, item: unknown) =>
                typeof item === "string" ? item.replaceAll(token, "[redacted]") : item,
              ),
            )
          : value;
      if (result.isError) {
        const structured = redacted(result.structuredContent);
        const parsed = mcpErrorSchema.safeParse(structured);
        if (parsed.success) throw new McpReplyError(parsed.data.error);
        const payload = structured ?? redacted(result.content);
        if (name === "skill_amend" && signal) {
          for (const reply of invalidArgumentReplies(payload)) {
            const faultReply = argumentFaultReplySchema.safeParse(reply);
            if (faultReply.success)
              throw new McpReplyError(
                { ...faultReply.data, code: reply.code, retryable: false },
                reply.details.issues,
              );
          }
        }
        throw new RuntimeError("CLOUD_REQUEST_REJECTED", JSON.stringify(payload));
      }
      if (result.structuredContent) return redacted(result.structuredContent);
      const content = result.content as {
        type: string;
        text?: string;
      }[];
      const text = content.find((c) => c.type === "text")?.text;
      if (!text) throw new RuntimeError("CLOUD_RESPONSE_INVALID");
      try {
        return redacted(JSON.parse(text));
      } catch (error) {
        if (name === "skill_amend" && signal)
          throw new RuntimeError("CLOUD_RESPONSE_INVALID");
        throw error;
      }
    } catch (e) {
      if (e instanceof RuntimeError) throw e;
      signal?.throwIfAborted();
      if (
        signal &&
        (e instanceof UnauthorizedError ||
          (e instanceof StreamableHTTPError && e.code === 401))
      )
        throw new RuntimeError("AUTHENTICATION_REQUIRED");
      throw new RuntimeError(
        "CLOUD_UNAVAILABLE",
        "Cloud connection failed or credentials expired",
      );
    } finally {
      await client.close().catch(() => undefined);
    }
  }
  async download(url: string, max: number, signal?: AbortSignal): Promise<Uint8Array> {
    if (new URL(url).origin !== new URL(this.endpoint).origin)
      throw new RuntimeError("DOWNLOAD_ORIGIN_INVALID");
    try {
      const response = await fetch(url, {
        headers: { Authorization: `Bearer ${await this.token()}` },
        redirect: "error",
        signal: signal ?? AbortSignal.timeout(15000),
      });
      if (signal && response.status === 401)
        throw new RuntimeError("AUTHENTICATION_REQUIRED");
      if (signal && response.status === 404)
        throw new RuntimeError("SKILL_FILE_NOT_FOUND");
      if (!response.ok || !response.body) throw new RuntimeError("CLOUD_UNAVAILABLE");
      const reader = response.body.getReader();
      const chunks: Uint8Array[] = [];
      let size = 0;
      try {
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          size += value.length;
          if (size > max) throw new RuntimeError("ASSET_TOO_LARGE");
          chunks.push(value);
        }
      } finally {
        await reader.cancel().catch(() => undefined);
      }
      return Buffer.concat(chunks);
    } catch (error) {
      if (error instanceof RuntimeError) throw error;
      throw new RuntimeError("CLOUD_UNAVAILABLE", "Asset download failed");
    }
  }
}
/** A hosted workspace, read and changed through its MCP tools. */
export class CloudWorkspaceProvider implements WorkspaceProvider {
  constructor(
    readonly workspace: Extract<
      WorkspaceRef,
      {
        provider: "cloud";
      }
    >,
    readonly transport: CloudTransport,
    readonly caller: CallerDeclaration = declaredCaller(),
    readonly serverDeclaresCaller = false,
  ) {}
  /** Connects with the credential of the profile the workspace names. */
  static fromProfiles(
    workspace: Extract<
      WorkspaceRef,
      {
        provider: "cloud";
      }
    >,
    profiles: Profiles,
    caller = declaredCaller(),
  ): CloudWorkspaceProvider {
    const profile = profiles.get(workspace.profile, workspace.endpoint);
    return new CloudWorkspaceProvider(
      workspace,
      new McpTransport(workspace.endpoint, () =>
        profile.auth === "oauth"
          ? accessToken(profiles, profile)
          : profiles.secrets.get(profile.credentialRef),
      ),
      caller,
      profile.auth === "oauth",
    );
  }
  private listsInstructions = true;
  private call(
    name: string,
    args: Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<unknown> {
    signal?.throwIfAborted();
    return this.transport.call(
      name,
      this.serverDeclaresCaller ? args : { ...args, caller: this.caller },
      signal,
    );
  }
  // Without a kind this lists skills only: skill projection, export and usage
  // membership never consider instructions documents, and skills_list keeps
  // its default kind so a pre-kind server accepts it.
  list(kind: SkillInfo["kind"] = "skill"): Promise<SkillInfo[]> {
    return kind === "skill" ? this.listKind("skill") : this.listInstructions();
  }
  private async listInstructions(): Promise<SkillInfo[]> {
    if (!this.listsInstructions) return [];
    try {
      return await this.listKind("instructions");
    } catch (error) {
      // A pre-kind server rejects the kind argument and has no instructions.
      if (!rejectsArgument(error, "kind")) throw error;
      this.listsInstructions = false;
      return [];
    }
  }
  /**
   * Every active skill the credential can read, in any visibility; the listing
   * reports each skill's current published version.
   */
  async publishedSkills(): Promise<PublishedSkill[]> {
    return (await this.listed("skill")).flatMap((s) =>
      s.archivedAt === null && s.currentVersion
        ? [
            {
              id: s.id,
              slug: s.slug,
              versionId: s.currentVersion.id,
              visibility: s.visibility,
            },
          ]
        : [],
    );
  }
  /** Lists one kind, reduced to the fields every provider reports. */
  private async listKind(kind: SkillInfo["kind"]): Promise<SkillInfo[]> {
    return (await this.listed(kind)).map((s) => ({
      id: s.id,
      slug: s.slug,
      name: s.name,
      description: s.summary,
      kind: s.kind ?? ("skill" as const),
    }));
  }
  /**
   * Reads every page of the workspace's listing, and fails on an entry of
   * another workspace or kind or on a repeated cursor.
   */
  private async listed(
    kind: SkillInfo["kind"],
    signal?: AbortSignal,
  ): Promise<SkillsListOutput["skills"]> {
    const items: SkillsListOutput["skills"] = [];
    let cursor: string | null = null;
    const seen = new Set<string>();
    do {
      const page = skillsListOutputSchema.parse(
        await this.call(
          "skills_list",
          {
            workspace: { id: this.workspace.id },
            limit: 100,
            cursor,
            // Omit the default so a pre-kind server still accepts skill listing.
            ...(kind === "skill" ? {} : { kind }),
          },
          signal,
        ),
      );
      if (
        page.workspace.id !== this.workspace.id ||
        page.skills.some((s) => s.workspaceId !== this.workspace.id)
      )
        throw new RuntimeError("WORKSPACE_MISMATCH");
      if (page.skills.some((s) => (s.kind ?? "skill") !== kind))
        throw new RuntimeError("SKILL_KIND_MISMATCH");
      items.push(...page.skills);
      cursor = page.nextCursor;
      if (cursor && seen.has(cursor)) throw new RuntimeError("PAGINATION_INVALID");
      if (cursor) seen.add(cursor);
    } while (cursor);
    return items;
  }
  // Check membership in this exact workspace before ID-only lifecycle
  // operations, which apply to skills and instructions documents alike.
  private async requireMember(skillId: string): Promise<void> {
    if ((await this.listKind("skill")).some((s) => s.id === skillId)) return;
    if ((await this.listInstructions()).some((s) => s.id === skillId)) return;
    throw new RuntimeError("SKILL_NOT_FOUND");
  }
  async versions(skillId: string): Promise<VersionInfo[]> {
    await this.requireMember(skillId);
    const items: VersionInfo[] = [];
    let cursor: string | null = null;
    const seen = new Set<string>();
    do {
      const page = skillVersionsListOutputSchema.parse(
        await this.call("skill_versions_list", {
          skill: { id: skillId },
          limit: 100,
          cursor,
        }),
      );
      if (page.skillId !== skillId) throw new RuntimeError("SKILL_MISMATCH");
      items.push(...page.versions);
      cursor = page.nextCursor;
      if (cursor && seen.has(cursor)) throw new RuntimeError("PAGINATION_INVALID");
      if (cursor) seen.add(cursor);
    } while (cursor);
    return items;
  }
  async retrieve(
    skillId: string,
    versionId?: string,
    expected?: SelectedVersion,
  ): Promise<Snapshot> {
    const output = await this.retrieveManifest(
      skillId,
      versionId ? { selector: "versionId", versionId } : { selector: "current" },
      expected,
    );
    const entrypoint = this.retrievedEntrypoint(output);
    const files = new Map<string, Uint8Array>([
      [entrypoint, Buffer.from(output.instructions)],
    ]);
    for (const descriptor of output.files) {
      if (descriptor.path !== entrypoint)
        files.set(descriptor.path, await this.retrieveFile(output, descriptor));
    }
    return this.verifyRetrievedBundle(output, files);
  }

  async fetchPublishedManifest(
    name: string,
    version: string | undefined,
    signal: AbortSignal,
  ): Promise<SkillRetrieveOutput> {
    const skills = (await this.listed("skill", signal)).filter(
      (s) => s.archivedAt === null,
    );
    const exact = skills.find((s) => s.id === name || s.slug === name);
    const names = exact ? [exact] : skills.filter((s) => s.name === name);
    if (names.length > 1) throw new RuntimeError("SKILL_NAME_AMBIGUOUS");
    const skill = names[0];
    if (!skill) throw new RuntimeError("SKILL_NOT_FOUND");
    const semantic = versionSelectorSchema.safeParse({
      selector: "semanticVersion",
      semanticVersion: version,
    });
    const selector = semantic.success
      ? semantic.data
      : version !== undefined
        ? { selector: "versionId" as const, versionId: version }
        : { selector: "current" as const };
    const output = await this.retrieveManifest(skill.id, selector, undefined, signal);
    if (
      (output.skill.kind ?? "skill") !== "skill" ||
      output.version.state !== "published" ||
      !output.version.semanticVersion
    )
      throw new RuntimeError("VERSION_UNAVAILABLE");
    return output;
  }

  async publishedManifest(
    skillId: string,
    versionId: string | undefined,
    signal: AbortSignal,
  ) {
    const output = await this.retrieveManifest(
      skillId,
      versionId ? { selector: "versionId", versionId } : { selector: "current" },
      undefined,
      signal,
    );
    if (
      (output.skill.kind ?? "skill") !== "skill" ||
      output.version.state !== "published" ||
      !output.version.semanticVersion
    )
      throw new RuntimeError("VERSION_UNAVAILABLE");
    return output;
  }

  async fetchManifestFiles(
    output: SkillRetrieveOutput,
    selected: readonly RetrievedFile[],
    signal: AbortSignal,
    onDownload?: (path: string) => () => void,
  ): Promise<ReadonlyMap<string, Uint8Array>> {
    const files = new Map<string, Uint8Array>();
    const entrypoint = this.retrievedEntrypoint(output);
    const queue = selected.values();
    await Promise.all(
      Array.from({ length: Math.min(8, selected.length) }, async () => {
        for (const file of queue) {
          signal.throwIfAborted();
          if (file.path === entrypoint) {
            files.set(file.path, Buffer.from(output.instructions));
            continue;
          }
          const finished = onDownload?.(file.path);
          files.set(file.path, await this.retrieveFile(output, file, signal));
          finished?.();
        }
      }),
    );
    signal.throwIfAborted();
    if (selected.length === output.files.length)
      await this.verifyRetrievedBundle(output, files);
    return files;
  }

  private retrievedEntrypoint(output: SkillRetrieveOutput): string {
    return output.skill.kind === "instructions" ? "AGENTS.md" : "SKILL.md";
  }

  private async retrieveManifest(
    skillId: string,
    version: SkillRetrieveInput["version"],
    expected?: SelectedVersion,
    signal?: AbortSignal,
  ): Promise<SkillRetrieveOutput> {
    const output = skillRetrieveOutputSchema.parse(
      await this.call(
        "skill_retrieve",
        {
          skill: { id: skillId },
          version,
        },
        signal,
      ),
    );
    if (
      output.skill.workspaceId !== this.workspace.id ||
      output.skill.id !== skillId ||
      (version.selector === "versionId" && output.version.id !== version.versionId) ||
      (version.selector === "semanticVersion" &&
        output.version.semanticVersion !== version.semanticVersion)
    )
      throw new RuntimeError("WORKSPACE_MISMATCH");
    const kind = output.skill.kind ?? ("skill" as const);
    // A later asset outage must never mask a contradiction in the selection.
    if (expected) assertSelectedVersion(expected, kind, output.version);
    const entrypoint = this.retrievedEntrypoint(output);
    const { manifest, digest, byteSize } = output.version;
    const paths = new Set(output.files.map((file) => file.path));
    const expanded = output.files.reduce((sum, file) => sum + file.byteSize, 0);
    if (
      manifest.digest !== digest ||
      manifest.byteSize !== byteSize ||
      manifest.expandedByteSize !== expanded ||
      manifest.fileCount !== output.files.length ||
      paths.size !== output.files.length ||
      !paths.has(entrypoint) ||
      !paths.has("skill.json") ||
      stableJson(manifest.files) !== stableJson(output.files)
    )
      throw new RuntimeError("DIGEST_MISMATCH");
    if (
      byteSize > BUNDLE_LIMITS.compressedBytes ||
      Buffer.byteLength(output.instructions) > BUNDLE_LIMITS.skillMarkdownBytes ||
      expanded > BUNDLE_LIMITS.expandedBytes
    )
      throw new RuntimeError("ASSET_TOO_LARGE");
    const instructions = Buffer.from(output.instructions);
    const entry = output.files.find((file) => file.path === entrypoint);
    verifyRetrievedFile(requireValue(entry), instructions);
    return output;
  }

  private async retrieveFile(
    output: SkillRetrieveOutput,
    descriptor: RetrievedFile,
    signal?: AbortSignal,
  ): Promise<Uint8Array> {
    const skillId = output.skill.id;
    const asset = skillAssetRetrieveOutputSchema.parse(
      await this.call(
        "skill_asset_retrieve",
        {
          skill: { id: skillId },
          version: { selector: "versionId", versionId: output.version.id },
          path: descriptor.path,
        },
        signal,
      ),
    );
    if (
      asset.skillId !== skillId ||
      asset.versionId !== output.version.id ||
      asset.path !== descriptor.path ||
      asset.bundleDigest !== output.version.digest
    )
      throw new RuntimeError("ASSET_IDENTITY_MISMATCH");
    if (
      asset.sha256 !== descriptor.sha256 ||
      asset.byteSize !== descriptor.byteSize ||
      asset.mediaType !== descriptor.mediaType
    )
      throw new RuntimeError("DIGEST_MISMATCH");
    const max = Math.min(descriptor.byteSize, BUNDLE_LIMITS.fileBytes);
    if (
      descriptor.byteSize > max ||
      (asset.delivery === "text" &&
        Buffer.byteLength(requireValue(asset.text), "utf8") > max) ||
      (asset.delivery === "base64" &&
        requireValue(asset.base64).length > 4 * Math.ceil(max / 3))
    )
      throw new RuntimeError(
        signal && descriptor.byteSize <= max ? "DIGEST_MISMATCH" : "ASSET_TOO_LARGE",
      );
    const bytes =
      asset.delivery === "text"
        ? Buffer.from(requireValue(asset.text))
        : asset.delivery === "base64"
          ? Buffer.from(requireValue(asset.base64), "base64")
          : await this.transport
              .download(requireValue(asset.url), max, signal)
              .catch((error: unknown) => {
                if (
                  signal &&
                  error instanceof RuntimeError &&
                  error.code === "ASSET_TOO_LARGE"
                )
                  throw new RuntimeError("DIGEST_MISMATCH");
                throw error;
              });
    verifyRetrievedFile(descriptor, bytes);
    return bytes;
  }

  private async verifyRetrievedBundle(
    output: SkillRetrieveOutput,
    files: ReadonlyMap<string, Uint8Array>,
  ): Promise<Snapshot> {
    const kind = output.skill.kind ?? "skill";
    const entrypoint = this.retrievedEntrypoint(output);
    const { digest, manifest } = output.version;
    const parsed = bundleJsonSchema.safeParse(
      parseJson(new TextDecoder().decode(files.get("skill.json"))),
    );
    if (!parsed.success) throw new RuntimeError("DIGEST_MISMATCH");
    const immutableSkill = parsed.data;
    if (
      bundleKind(immutableSkill) !== kind ||
      bundleEntrypoint(immutableSkill) !== entrypoint
    )
      throw new RuntimeError("DIGEST_MISMATCH");
    // Rebuilding regenerates skill.json. Its original descriptor must also
    // match the canonical inventory, including the inline entrypoint.
    const current = await canonicalizeBundleFiles({ skill: immutableSkill, files });
    const bundle = await verifyBundleDigest(current, digest);
    if (
      !bundle ||
      (current.digest !== digest && output.version.state !== "published") ||
      stableJson(bundle.manifest) !== stableJson(manifest)
    )
      throw new RuntimeError("DIGEST_MISMATCH");
    return {
      workspace: this.workspace,
      skill: {
        id: output.skill.id,
        slug: immutableSkill.slug,
        name: immutableSkill.name,
        description: immutableSkill.description,
        kind,
      },
      version: output.version,
      bundle,
    };
  }
  async reportUsage(
    event: UsageEvent,
    membership?: ReadonlySet<string>,
  ): Promise<string> {
    if (
      event.workspace !== workspaceKey(this.workspace) ||
      event.type === "skill_success_verified"
    )
      throw new RuntimeError("USAGE_SCOPE_INVALID");
    if (
      !(membership ?? new Set((await this.list()).map((skill) => skill.id))).has(
        event.skillId,
      )
    )
      throw new RuntimeError("SKILL_NOT_FOUND");
    const {
      id,
      timestamp,
      type,
      installationId,
      agent,
      model,
      sessionId,
      delivery,
      freshness,
    } = event;
    const output = skillUsageReportOutputSchema.parse(
      await this.call("skill_usage_report", {
        skill: { id: event.skillId },
        versionId: event.versionId,
        event: {
          id,
          timestamp,
          type,
          installationId,
          agent,
          model,
          sessionId,
          delivery,
          freshness,
        },
      }),
    );
    if (output.acceptedId !== id) throw new RuntimeError("ANALYTICS_ACK_INVALID");
    return id;
  }
  async create(request: CreateRequest): Promise<{
    skillId: string;
    versionId: string;
  }> {
    const output = skillCreateOutputSchema.parse(
      await this.call("skill_create", {
        ...request,
        workspace: { id: this.workspace.id },
      }),
    );
    if (output.skill.workspaceId !== this.workspace.id)
      throw new RuntimeError("WORKSPACE_MISMATCH");
    return { skillId: output.skill.id, versionId: output.version.id };
  }
  async amend(request: AmendRequest): Promise<{ skillId: string; versionId: string }>;
  async amend(
    request: FolderAmendRequest,
    folder: {
      signal: AbortSignal;
      beforeFallback: (request: FolderAmendRequest) => void;
    },
  ): Promise<FolderAmendAnswer>;
  async amend(
    request: AmendRequest,
    folder?: {
      signal: AbortSignal;
      beforeFallback: (request: FolderAmendRequest) => void;
    },
  ) {
    let answer: unknown;
    const send = async (args: Record<string, unknown>) => {
      try {
        folder?.signal.throwIfAborted();
        return await (folder
          ? this.transport.call("skill_amend", args, folder.signal)
          : this.call("skill_amend", args));
      } catch (error) {
        if (args.includeResult !== true || !rejectsArgument(error, "includeResult"))
          throw error;
        const fallback = { ...args };
        delete fallback.includeResult;
        if (folder) {
          folder.signal.throwIfAborted();
          folder.beforeFallback(fallback as FolderAmendRequest);
          return this.transport.call("skill_amend", fallback, folder.signal);
        }
        return this.call("skill_amend", fallback);
      }
    };
    if (folder) answer = await send(request);
    else {
      await this.retrieve(request.skillId, request.baseVersionId);
      answer = await send({ ...request, includeResult: true });
    }
    // Legacy callers only consume the original response fields.
    const schema = folder
      ? amendOutputSchema
      : amendOutputSchema.omit({ result: true });
    const parsed = schema.safeParse(answer);
    if (!parsed.success) {
      if (folder) throw new RuntimeError("CLOUD_RESPONSE_INVALID");
      throw parsed.error;
    }
    const output = parsed.data;
    if (
      output.skillId !== request.skillId ||
      output.baseVersionId !== request.baseVersionId
    )
      throw new RuntimeError("SKILL_MISMATCH");
    return folder
      ? output
      : { skillId: output.skillId, versionId: output.candidate.id };
  }
  /** A mark for the access key in use. It tells two keys apart and cannot be turned back. */
  async senderMark(): Promise<string> {
    if (!(this.transport instanceof McpTransport))
      throw new RuntimeError("CREDENTIAL_UNAVAILABLE");
    return hash(`skillplane-amend-sender:${await this.transport.token()}`).slice(0, 16);
  }
  async candidates(skillId: string): Promise<unknown> {
    await this.requireMember(skillId);
    const items = [];
    for await (const page of this.candidatePages(skillId)) items.push(...page);
    return items;
  }
  /** What became of one change, or undefined when the server does not list it. */
  async reviewStatus(skillId: string, reviewId: string, signal: AbortSignal) {
    for await (const page of this.candidatePages(skillId, signal)) {
      const found = page.find(({ review }) => review.id === reviewId);
      if (found) return found.review.status;
    }
    return undefined;
  }
  private async *candidatePages(skillId: string, signal?: AbortSignal) {
    let cursor: string | null = null;
    const seen = new Set<string>();
    do {
      const page = skillCandidatesListOutputSchema.parse(
        await this.call(
          "skill_candidates_list",
          { skill: { id: skillId }, limit: 100, cursor },
          signal,
        ),
      );
      if (page.skillId !== skillId) throw new RuntimeError("SKILL_MISMATCH");
      yield page.candidates;
      cursor = page.nextCursor;
      if (cursor && seen.has(cursor)) throw new RuntimeError("PAGINATION_INVALID");
      if (cursor) seen.add(cursor);
    } while (cursor);
  }
  async decide(
    skillId: string,
    reviewId: string,
    expectedUpdatedAt: string,
    approve: boolean,
    reason: string,
    idempotencyKey: string,
  ): Promise<unknown> {
    await this.requireMember(skillId);
    const output = skillCandidateDecisionOutputSchema.parse(
      await this.call(approve ? "skill_candidate_approve" : "skill_candidate_reject", {
        skill: { id: skillId },
        reviewId,
        expectedUpdatedAt,
        reason,
        idempotencyKey,
      }),
    );
    if (output.skillId !== skillId) throw new RuntimeError("SKILL_MISMATCH");
    return output;
  }
}
