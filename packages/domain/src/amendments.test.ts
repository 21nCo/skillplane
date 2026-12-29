import { sha256Hex } from "@skillplane/storage";
import { describe, expect, it } from "vitest";
import {
  applyAmendmentOperations,
  collectAmendmentInput,
  parseAmendmentOperations,
  parseCallerDeclaration,
} from "./amendments.js";
import { DomainError } from "./errors.js";
import type { UserPrincipal } from "./principal.js";

const encoder = new TextEncoder();
const decoder = new TextDecoder();
const principal: UserPrincipal = {
  kind: "user",
  actorId: "user:editor",
  userId: "user:editor",
  sessionId: "session:one",
  workspaceId: "workspace:one",
  role: "editor",
};

describe("deterministic amendment operations", () => {
  it("applies add, replace, and delete with expected digests", async () => {
    const originalSkill = encoder.encode("# Review\n\nOld.\n");
    const originalReference = encoder.encode("Remove me");
    const operations = parseAmendmentOperations([
      {
        operation: "replace",
        path: "SKILL.md",
        expectedSha256: await sha256Hex(originalSkill),
        content: "# Review\n\nNew.\n",
      },
      {
        operation: "delete",
        path: "references/old.md",
        expectedSha256: await sha256Hex(originalReference),
      },
      {
        operation: "add",
        path: "references/new.md",
        expectedSha256: null,
        content: "New evidence",
      },
    ]);
    const result = await applyAmendmentOperations(
      new Map([
        ["SKILL.md", originalSkill],
        ["references/old.md", originalReference],
      ]),
      operations,
    );
    expect(decoder.decode(result.get("SKILL.md"))).toContain("New.");
    expect(result.has("references/old.md")).toBe(false);
    expect(decoder.decode(result.get("references/new.md"))).toBe("New evidence");
  });

  it("returns SKILL_VERSION_CONFLICT for an incorrect file digest", async () => {
    const operations = parseAmendmentOperations([
      {
        operation: "replace",
        path: "SKILL.md",
        expectedSha256: "0".repeat(64),
        content: "# Changed",
      },
    ]);
    await expect(
      applyAmendmentOperations(
        new Map([["SKILL.md", encoder.encode("# Original")]]),
        operations,
      ),
    ).rejects.toMatchObject({ code: "SKILL_VERSION_CONFLICT" });
  });

  it("rejects generated metadata, duplicate paths, and unexpected operation fields", () => {
    for (const changes of [
      [
        {
          operation: "delete",
          path: "skill.json",
          expectedSha256: "0".repeat(64),
        },
      ],
      [
        {
          operation: "add",
          path: "references/A.md",
          expectedSha256: null,
          content: "A",
        },
        {
          operation: "add",
          path: "references/a.md",
          expectedSha256: null,
          content: "B",
        },
      ],
      [
        {
          operation: "add",
          path: "references/a.md",
          expectedSha256: null,
          content: "A",
          userId: "user:attacker",
        },
      ],
    ]) {
      expect(() => parseAmendmentOperations(changes)).toThrow(DomainError);
    }
  });

  it("keeps authenticated and declared identities separate", () => {
    expect(
      parseCallerDeclaration(
        {
          agent: "codex",
          model: "gpt-5",
          client: "mcp",
          runId: "run:123",
        },
        principal,
      ),
    ).toMatchObject({
      agent: "codex",
      model: "gpt-5",
      forUserId: principal.userId,
    });
    expect(() =>
      parseCallerDeclaration(
        {
          agent: "codex",
          model: "gpt-5",
          client: "mcp",
          runId: "run:123",
          forUserId: "user:other",
        },
        principal,
      ),
    ).toThrowError(/cannot replace the authenticated user/u);
    expect(() =>
      parseCallerDeclaration(
        {
          agent: "codex",
          model: "gpt-5",
          client: "mcp",
          runId: "run:123",
          userId: "user:other",
        },
        principal,
      ),
    ).toThrowError(/not supported/u);
  });
});

describe("amendment validation faults", () => {
  const learning = {
    summary: "Focus on the source",
    observation: "The source has changed",
    rationale: "The skill should use current evidence",
    confidence: "high",
  };
  const caller = {
    agent: "test-agent",
    model: "test-model",
    client: "test-client",
    runId: "test-run",
  };

  function faultOf(
    changes: unknown,
    learningInput: unknown,
    callerInput: unknown = caller,
    baseVersionId: unknown = "skill-version:test",
  ) {
    try {
      collectAmendmentInput({
        baseVersionId,
        proposedBump: "patch",
        changes,
        learning: learningInput,
        caller: callerInput,
        principal,
      });
    } catch (error) {
      if (error instanceof DomainError) return error;
      throw error;
    }
    throw new Error("Expected an amendment validation fault");
  }

  it("reports a missing base version together with the other amendment faults", () => {
    const error = faultOf(
      [{ operation: "add", path: "../test-path" }],
      learning,
      caller,
      "",
    );
    expect(JSON.parse(String(error.details?.faults))).toEqual([
      expect.objectContaining({ field: "baseVersionId" }),
      expect.objectContaining({ field: "changes[0].path" }),
      expect.objectContaining({ field: "changes[0]" }),
      expect.objectContaining({ field: "learning.evidence" }),
      expect.objectContaining({ field: "learning.validation" }),
    ]);
  });

  it("reports the bad path, missing content, evidence, and validation together", () => {
    const error = faultOf([{ operation: "add", path: "../test-path" }], learning);
    expect(error.code).toBe("SKILL_PATH_INVALID");
    expect(error.message).toBe("Empty and traversing path segments are forbidden");
    expect(error.details).toMatchObject({ field: "changes[0].path", faultCount: 4 });
    expect(
      JSON.parse(String(error.details?.faults)).map(
        (entry: { field: string }) => entry.field,
      ),
    ).toEqual([
      "changes[0].path",
      "changes[0]",
      "learning.evidence",
      "learning.validation",
    ]);
  });

  it("accepts an omitted add digest and gives the same instruction for every wrong value", () => {
    const add = {
      operation: "add",
      path: "references/test-note.md",
      content: "test-note",
    };
    expect(parseAmendmentOperations([add])[0]?.expectedSha256).toBeNull();
    for (const value of ["a".repeat(64), false, ""]) {
      expect(faultOf([{ ...add, expectedSha256: value }], learning).message).toBe(
        "leave it out or send null for a new file",
      );
    }
  });

  it("keeps 50 whole entries and the full count for 60 faults", () => {
    const changes = Array.from({ length: 60 }, () => ({
      operation: "add",
      path: "../test-path",
      content: "test-content",
    }));
    const error = faultOf(changes, {
      ...learning,
      evidenceUnavailableReason: "test-reason",
      validationNotRunReason: "test-reason",
    });
    const text = String(error.details?.faults);
    expect(error.details?.faultCount).toBe(60);
    expect(text.length).toBeLessThanOrEqual(16_384);
    expect(JSON.parse(text)).toHaveLength(50);
    expect(JSON.parse(text).at(-1)).toEqual({
      field: "changes[49].path",
      fault: "Empty and traversing path segments are forbidden",
      expected: "A unique amendable bundle path",
    });
  });

  it("never returns a secret-like value, pathname, or unknown key in a fault", () => {
    const secret = "ghp_" + "test-fake-key-value";
    const error = faultOf(
      [{ operation: "add", path: `../${secret}`, content: "test-content" }],
      { ...learning, summary: secret, extra: { [secret]: secret } },
      { ...caller, model: 7, [secret]: secret },
    );
    expect(
      JSON.stringify({ message: error.message, details: error.details }),
    ).not.toContain(secret);
    expect(error.details?.faultCount).toBe(8);
    expect(JSON.parse(String(error.details?.faults))).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ field: "learning.summary" }),
        expect.objectContaining({ field: "learning.extra.[unknown]" }),
        expect.objectContaining({ field: "caller.[unknown]" }),
        expect.objectContaining({ field: "caller.model" }),
      ]),
    );
  });
});
