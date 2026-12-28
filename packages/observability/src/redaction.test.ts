import { describe, expect, it } from "vitest";
import { redactAuditMetadata } from "./redaction.js";
import { auditMetadata } from "./audit.js";

describe("audit redaction", () => {
  it("removes prompt, skill body, OTP, email, token, secret, and nested values", () => {
    const result = redactAuditMetadata({
      prompt: "Review the repository",
      nested: {
        skillBody: "# Secret instructions",
        otp: "123456",
        email: "person@example.test",
        accessToken: "secret",
        allowed: "skill:review",
      },
      authorization: "Bearer not-persisted",
      credentials: ["spk_skillplaneagentcredentialvalue"],
      safe: ["model:gpt", { contextId: "context:one" }],
    });

    expect(result.value).toEqual({
      credentials: [],
      nested: { allowed: "skill:review" },
      safe: ["model:gpt", { contextId: "context:one" }],
    });
    expect(result.removedFieldCount).toBe(7);
    expect(JSON.stringify(result.value)).not.toContain("example.test");
  });

  it.each(["oat", "ort", "oac"])("removes OAuth %s values", (prefix) => {
    const result = redactAuditMetadata({
      detail: `rejected ${prefix}_${"test-value-".repeat(4)}`,
      grantId: "ogr_test-grant-identifier",
    });
    expect(result.value).toEqual({ grantId: "ogr_test-grant-identifier" });
  });

  it("removes GitHub tokens and private keys under innocuous keys", () => {
    const installationToken = `ghs_${"A1b2".repeat(9)}`;
    // A stateless installation token: ghs_<app id>_<JWT-shaped value>.
    const stateless = ["ghs", "123456", "test-header.test-payload.test-signature"].join(
      "_",
    );
    const armor = (edge: "BEGIN" | "END") => `-----${edge} RSA ` + "PRIVATE KEY-----";
    const result = redactAuditMetadata({
      githubError: `GitHub rejected ${installationToken}`,
      detail: `GitHub rejected ${stateless}`,
      key: [armor("BEGIN"), "testkeybody", armor("END")].join("\n"),
      repository: "acme/skills",
    });
    expect(result.value).toEqual({ repository: "acme/skills" });
    expect(result.removedFieldCount).toBe(3);
  });

  it("keeps controlled caller fields and labels them as caller-declared", () => {
    const metadata = auditMetadata({
      workspaceId: "workspace:one",
      eventType: "mcp.skill_retrieve.success",
      action: "skill_retrieve",
      outcome: "success",
      actorType: "service_principal",
      actorId: "service:one",
      requestId: "request:one",
      caller: {
        agentId: "agent:codex",
        agentName: "Codex",
        modelProvider: "openai",
        modelName: "gpt",
        modelVersion: "5",
        clientName: "zed",
        clientVersion: "1",
        runId: "run:one",
        sessionId: "session:one",
        conversationId: "conversation:one",
      },
      skillId: "skill:one",
      latencyMs: 12.345,
    });

    expect(metadata).toMatchObject({
      skillId: "skill:one",
      latencyMs: 12.3,
      caller: {
        agentName: "Codex",
        modelName: "gpt",
        trust: "caller-declared",
      },
    });
  });

  it("keeps ordinary labels and drops explicitly assigned credentials", () => {
    const { value } = redactAuditMetadata({
      clientName: "Basic Assistant",
      agentName: "laughs_every_day",
      agentDetail: "authToken=test-auth-token",
      clientDetail: "assistant_password=test-password",
    });

    expect(value).toEqual({
      clientName: "Basic Assistant",
      agentName: "laughs_every_day",
    });
  });
});
