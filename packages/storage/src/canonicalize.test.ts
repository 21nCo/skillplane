import fc from "fast-check";
import { strToU8, unzipSync, zipSync } from "fflate";
import { describe, expect, it } from "vitest";
import goldenDigests from "../tests/fixtures/canonical-digests.json" with { type: "json" };
import { createTestBundle } from "../tests/support/bundle-fixture.js";
import {
  canonicalizeBundle,
  canonicalizeBundleFiles,
  verifyBundleDigest,
} from "./canonicalize.js";
import { sha256Hex } from "./validate.js";

function midnightArchive(bytes: Uint8Array) {
  return zipSync(unzipSync(bytes), {
    attrs: 0o100644 << 16,
    level: 9,
    mtime: "1980-01-01T00:00:00",
    os: 3,
  });
}

describe("canonical bundle", () => {
  it("recovers the exact midnight v1 archive only on a full digest match", async () => {
    const current = await canonicalizeBundle(
      await createTestBundle({ "SKILL.md": "# Read\n", "assets/data.txt": "test" }),
    );
    const bytes = midnightArchive(current.bytes);
    const digest = `sha256:${await sha256Hex(bytes)}`;
    expect(digest).not.toBe(current.digest);
    expect(await verifyBundleDigest(current, current.digest)).toBe(current);
    const legacy = await verifyBundleDigest(current, digest);
    expect(legacy?.bytes).toEqual(bytes);
    expect(legacy?.digest).toBe(digest);
    expect(legacy?.manifest).toEqual({ ...current.manifest, digest });
    expect((await canonicalizeBundle(bytes)).bytes).toEqual(current.bytes);

    // A single altered local timestamp must not match either encoding.
    bytes[10] = 1;
    expect(
      await verifyBundleDigest(current, `sha256:${await sha256Hex(bytes)}`),
    ).toBeUndefined();
  });

  it("never accepts midnight for v2 skills or v1 instructions", async () => {
    const metadata = { name: "Test", slug: "test", description: "", tags: [] };
    const composed = await canonicalizeBundleFiles({
      skill: {
        ...metadata,
        formatVersion: 2,
        entrypoints: { execute: "SKILL.md" },
        dependencies: [],
      },
      files: new Map([["SKILL.md", strToU8("# Skill")]]),
    });
    const document = await canonicalizeBundleFiles({
      skill: {
        ...metadata,
        formatVersion: 1,
        kind: "instructions",
        entrypoint: "AGENTS.md",
      },
      files: new Map([["AGENTS.md", strToU8("# Instructions")]]),
    });
    for (const current of [composed, document]) {
      const digest = `sha256:${await sha256Hex(midnightArchive(current.bytes))}`;
      expect(await verifyBundleDigest(current, current.digest)).toBe(current);
      expect(await verifyBundleDigest(current, digest)).toBeUndefined();
    }
  });

  it("matches the versioned canonical fixture digests", async () => {
    const minimal = await canonicalizeBundle(
      await createTestBundle(
        { "SKILL.md": "# Minimal skill\n" },
        { name: "Minimal skill", slug: "minimal-skill" },
      ),
    );
    const portable = await canonicalizeBundle(
      await createTestBundle(
        {
          "SKILL.md": "# Pull request review\n\nReview for correctness.\n",
          "references/checklist.md": "- Tests\n- Security\n",
          "scripts/check.sh": "#!/bin/sh\nexit 0\n",
        },
        { name: "PR review", slug: "pr-review" },
      ),
    );
    expect({
      minimal: { digest: minimal.digest, byteSize: minimal.bytes.byteLength },
      portable: { digest: portable.digest, byteSize: portable.bytes.byteLength },
    }).toEqual(goldenDigests);
  });

  it("pins ZIP calendar fields without changing the v1 reference bytes", async () => {
    const bundle = await canonicalizeBundle(
      await createTestBundle({ "SKILL.md": "# Timestamp\n" }),
    );
    const header = new DataView(
      bundle.bytes.buffer,
      bundle.bytes.byteOffset,
      bundle.bytes.byteLength,
    );
    expect(header.getUint32(0, true)).toBe(0x04034b50);
    // DOS local time 05:30:00 and date 1980-01-01, regardless of TZ.
    expect(header.getUint16(10, true)).toBe((5 << 11) | (30 << 5));
    expect(header.getUint16(12, true)).toBe((1 << 5) | 1);
  });

  it("produces byte-identical output across ordering and timestamps", async () => {
    const files = {
      "SKILL.md": "# Pull request review\n\nReview for correctness.\n",
      "references/checklist.md": "- Tests\n- Security\n",
      "scripts/check.sh": "#!/bin/sh\nexit 0\n",
    };
    const first = await createTestBundle(files, {
      slug: "pr-review",
      name: "PR review",
      order: ["scripts/check.sh", "SKILL.md", "references/checklist.md"],
      mtime: new Date("2020-01-02T04:06:00Z"),
    });
    const second = await createTestBundle(files, {
      slug: "pr-review",
      name: "PR review",
      order: ["references/checklist.md", "SKILL.md", "scripts/check.sh"],
      mtime: new Date("2026-07-25T06:00:00Z"),
    });
    const a = await canonicalizeBundle(first);
    const b = await canonicalizeBundle(second);
    expect(a.bytes).toEqual(b.bytes);
    expect(a.digest).toBe(b.digest);
    expect(a.manifest.files.map((file) => file.path)).toEqual([
      "SKILL.md",
      "references/checklist.md",
      "scripts/check.sh",
      "skill.json",
    ]);
  });

  it("is idempotent and preserves every declared file digest", async () => {
    const input = await createTestBundle({
      "SKILL.md": "# One\n",
      "assets/data.txt": "data",
    });
    const first = await canonicalizeBundle(input);
    const second = await canonicalizeBundle(first.bytes);
    expect(second.bytes).toEqual(first.bytes);
    expect(second.manifest).toEqual(first.manifest);
  });

  it("holds determinism over generated portable bundle inventories", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.array(
          fc.record({
            body: fc.string({ maxLength: 120 }),
            suffix: fc.integer({ min: 0, max: 20 }),
          }),
          { minLength: 1, maxLength: 8 },
        ),
        async (values) => {
          const deduplicated = new Map<number, string>();
          for (const value of values) deduplicated.set(value.suffix, value.body);
          const files: Record<string, string> = {
            "SKILL.md": "# Generated skill\n",
          };
          for (const [suffix, body] of deduplicated) {
            files[`references/file-${suffix}.md`] = body;
          }
          const forward = Object.keys(files);
          const reverse = [...forward].reverse();
          const first = await canonicalizeBundle(
            await createTestBundle(files, {
              order: forward,
              mtime: new Date("2010-01-01T00:00:00Z"),
            }),
          );
          const second = await canonicalizeBundle(
            await createTestBundle(files, {
              order: reverse,
              mtime: new Date("2030-12-30T00:00:00Z"),
            }),
          );
          expect(second.bytes).toEqual(first.bytes);
          expect(second.digest).toBe(first.digest);
        },
      ),
      { numRuns: 75, seed: 20_260_725 },
    );
    // 75 seeded runs take ~0.3s alone but approach the 5s default under parallel CI load.
  }, 30_000);
});
