import { expect, it, vi } from "vitest";
import { sendProjectionReviewNotice } from "./index.js";

const testAddress = (name: string) => `${name}@${"example.test"}`;
const sender = testAddress("test-sender");
const message = {
  workspaceId: "test-workspace",
  recipients: [testAddress("test-owner"), testAddress("test-admin")],
  changes: [
    {
      skillName: "Test skill",
      proposedBump: "patch" as const,
      reason: "policy_requires_review",
      reviewUrl:
        "https://app.example.test/test-workspace/skills/test-skill/candidates/test-review",
    },
  ] as const,
};

it("sends one mail for the whole batch and hides the recipients from each other", async () => {
  const send = vi.fn().mockResolvedValue({ messageId: "test-message" });
  await expect(
    sendProjectionReviewNotice(
      { SEND_EMAIL: { send }, SKILLPLANE_OTP_FROM: sender },
      message,
    ),
  ).resolves.toBe("sent");
  expect(send).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({
      from: sender,
      bcc: message.recipients,
      text: expect.stringContaining(message.changes[0].reviewUrl),
    }),
  );
  const sent = send.mock.calls[0]?.[0];
  expect(sent).not.toHaveProperty("to");
  expect(sent).not.toHaveProperty("cc");
  expect(sent).not.toHaveProperty("idempotencyKey");
  for (const recipient of message.recipients) {
    expect(`${sent.subject}${sent.text}${sent.html}`).not.toContain(recipient);
  }
});

it.each([
  "E_RATE_LIMITED",
  "E_SERVICE_UNAVAILABLE",
  "E_TEMPORARY_FAILURE",
  "E_INTERNAL_SERVER_ERROR",
])("recognizes definite provider refusal %s", async (code) => {
  const send = vi.fn().mockRejectedValue({ code });
  await expect(
    sendProjectionReviewNotice(
      { SEND_EMAIL: { send }, SKILLPLANE_OTP_FROM: sender },
      message,
    ),
  ).resolves.toBe("refused");
  expect(send).toHaveBeenCalledOnce();
});

it("reports missing bindings as a definite refusal", async () => {
  await expect(
    sendProjectionReviewNotice({ SKILLPLANE_OTP_FROM: sender }, message),
  ).resolves.toBe("refused");
});

it("treats upstream, unknown exceptions, and missing message ids as ambiguous", async () => {
  const send = vi
    .fn()
    .mockRejectedValueOnce({ code: "E_UPSTREAM" })
    .mockRejectedValueOnce(new Error("test delivery error"))
    .mockResolvedValueOnce({ messageId: "" });
  for (let attempt = 0; attempt < 3; attempt += 1) {
    await expect(
      sendProjectionReviewNotice(
        { SEND_EMAIL: { send }, SKILLPLANE_OTP_FROM: sender },
        message,
      ),
    ).rejects.toThrow();
  }
  expect(send).toHaveBeenCalledTimes(3);
});
