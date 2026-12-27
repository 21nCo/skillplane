import { canonicalizeBundleFiles, sha256Hex } from "@skillplane/storage";
import { describe, expect, it, vi } from "vitest";
import { skillAssetRetrieve } from "./assets.js";
import { loadExactCanonicalBundle, skillRetrieve } from "./retrieve.js";
import type { ResolvedVersion } from "./resolve.js";
import type { McpToolRuntime, ToolExecution } from "./shared.js";

const resolveVersion = vi.hoisted(() => vi.fn());
vi.mock("./resolve.js", () => ({
  resolveVersion,
  resolveSkill: (_runtime: McpToolRuntime, execution: ToolExecution) => {
    execution.setScope({ workspaceId: "workspace:test" });
    return { id: "skill:test", kind: "skill", tags: [] };
  },
}));

async function fixture(
  files = new Map([["SKILL.md", new TextEncoder().encode("# Test\n")]]),
) {
  const current = await canonicalizeBundleFiles({
    skill: {
      formatVersion: 1,
      entrypoint: "SKILL.md",
      name: "Test",
      slug: "test",
      description: "",
      tags: [],
    },
    files,
  });
  // Each file has a local header and a central record.
  const bytes = current.bytes.slice();
  const view = new DataView(bytes.buffer);
  let changed = 0;
  for (let i = 0; i <= bytes.length - 4; i++) {
    const signature = view.getUint32(i, true);
    if (signature === 0x04034b50 || signature === 0x02014b50) {
      view.setUint16(i + (signature === 0x04034b50 ? 10 : 12), 0, true);
      changed++;
    }
  }
  expect(changed).toBe(current.files.size * 2);
  const digest = `sha256:${await sha256Hex(bytes)}` as const;
  const version = {
    id: "version:test",
    objectKey: "test-bundle.zip",
    state: "published",
    digest,
    byteSize: bytes.length,
    manifest: { ...current.manifest, digest },
  } as ResolvedVersion;
  const getCanonicalBundle = vi.fn().mockResolvedValue({ bytes });
  const runtime = {
    audit: { record: vi.fn() },
    identity: { actorType: "user", actorId: "user:test" },
    services: { bundleStorage: { getCanonicalBundle } },
  } as unknown as McpToolRuntime;
  return { runtime, version, getCanonicalBundle, bytes, current };
}

describe("loadExactCanonicalBundle", () => {
  it.each(["midnight", "current"])(
    "preserves leading BOMs in %s inline Markdown and text assets",
    async (encoding) => {
      const instructions = "\uFEFF# Test\n";
      const text = "\uFEFFDetails";
      const path = "references/detail.txt";
      const { runtime, version, current, getCanonicalBundle } = await fixture(
        new Map([
          ["SKILL.md", new TextEncoder().encode(instructions)],
          [path, new TextEncoder().encode(text)],
        ]),
      );
      if (encoding === "current") {
        getCanonicalBundle.mockResolvedValue({ bytes: current.bytes });
        resolveVersion.mockResolvedValue({
          ...version,
          digest: current.digest,
          manifest: current.manifest,
          byteSize: current.bytes.length,
        });
      } else resolveVersion.mockResolvedValue(version);
      const input = {
        skill: { id: "skill:test" },
        version: { selector: "current" },
        caller: {
          agentId: "test",
          agentName: "test",
          modelProvider: "unknown",
          modelName: "unknown",
          modelVersion: "unknown",
          clientName: "test",
          clientVersion: "1",
          runId: "test",
          sessionId: "test",
          conversationId: "test",
        },
      } as const;
      expect((await skillRetrieve(runtime, input)).structuredContent).toMatchObject({
        instructions,
      });
      const asset = await skillAssetRetrieve(runtime, {
        ...input,
        path,
        responseMode: "inline",
      });
      expect(asset.structuredContent).toMatchObject({ delivery: "text", text });
    },
  );

  it("retains the stored bytes and manifest of a published midnight skill", async () => {
    const { runtime, version, bytes, getCanonicalBundle } = await fixture();
    const bundle = await loadExactCanonicalBundle(runtime, version);
    expect(getCanonicalBundle).toHaveBeenCalledWith(version.objectKey, version.digest);
    expect(bundle.bytes).toEqual(bytes);
    expect(bundle.digest).toBe(version.digest);
    expect(bundle.manifest).toEqual(version.manifest);
  });

  it("requires the full digest, stored bytes, size and recorded manifest", async () => {
    const { runtime, version, getCanonicalBundle, current } = await fixture();
    const mismatch = { code: "R2_OBJECT_MISMATCH", status: 503 };
    for (const change of [
      { digest: `sha256:${"0".repeat(64)}` as const },
      { byteSize: version.byteSize + 1 },
      { manifest: { ...version.manifest, fileCount: 1 } },
      { state: "draft" as const },
    ]) {
      await expect(
        loadExactCanonicalBundle(runtime, { ...version, ...change }),
      ).rejects.toMatchObject(mismatch);
    }
    getCanonicalBundle.mockResolvedValue({ bytes: current.bytes });
    await expect(loadExactCanonicalBundle(runtime, version)).rejects.toMatchObject(
      mismatch,
    );
    const modern = await loadExactCanonicalBundle(runtime, {
      ...version,
      digest: current.digest,
      manifest: current.manifest,
    });
    expect(modern.bytes).toEqual(current.bytes);
  });
});
