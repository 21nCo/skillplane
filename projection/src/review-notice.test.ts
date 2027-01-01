import { expect, it, vi } from "vitest";
import type { CloudflareEmailMessage } from "@skillplane/email";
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

const running = new AbortController().signal;
const deliver = (
  send: ReturnType<typeof vi.fn>,
  to: Parameters<typeof sendProjectionReviewNotice>[1] = message,
  signal = running,
) =>
  sendProjectionReviewNotice(
    { SEND_EMAIL: { send }, SKILLPLANE_OTP_FROM: sender } as Parameters<
      typeof sendProjectionReviewNotice
    >[0],
    to,
    signal,
  );
const addressees = (send: ReturnType<typeof vi.fn>) =>
  send.mock.calls.map(([sent]) => (sent as { to: string }).to);

it("sends each person one mail of their own for the whole batch", async () => {
  const send = vi.fn().mockResolvedValue({ messageId: "test-message" });
  await expect(deliver(send)).resolves.toBe("sent");
  expect(addressees(send)).toEqual(message.recipients);
  for (const [sent] of send.mock.calls) {
    expect(sent).toMatchObject({
      from: sender,
      text: expect.stringContaining(message.changes[0].reviewUrl),
    });
    expect(sent).not.toHaveProperty("bcc");
    expect(sent).not.toHaveProperty("cc");
    expect(sent).not.toHaveProperty("idempotencyKey");
    for (const recipient of message.recipients) {
      expect(`${sent.subject}${sent.text}${sent.html}`).not.toContain(recipient);
    }
  }
});

it("calls a callable binding method without Function.prototype", async () => {
  const send = vi.fn().mockResolvedValue({ messageId: "test-message" });
  const binding = {
    send(mail: CloudflareEmailMessage) {
      expect(this).toBe(binding);
      return send(mail);
    },
  };
  Object.setPrototypeOf(binding.send, null);
  await expect(
    sendProjectionReviewNotice(
      { SEND_EMAIL: binding, SKILLPLANE_OTP_FROM: sender },
      message,
      running,
    ),
  ).resolves.toBe("sent");
  expect(addressees(send)).toEqual(message.recipients);
});

it.each([0, 1, 2])(
  "still mails the other two when address %i is refused",
  async (blocked) => {
    const recipients = ["test-one", "test-two", "test-three"].map(testAddress);
    const send = vi.fn((sent: { to: string }) =>
      sent.to === recipients[blocked]
        ? Promise.reject(
            Object.assign(new Error("test refusal"), {
              code: "E_RECIPIENT_SUPPRESSED",
            }),
          )
        : Promise.resolve({ messageId: "test-message" }),
    );
    await expect(deliver(send, { ...message, recipients })).resolves.toBe("sent");
    expect(addressees(send)).toEqual(recipients);
  },
);

it("asks for a repeat only when every address was refused for certain", async () => {
  const send = vi
    .fn()
    .mockRejectedValueOnce({ code: "E_RECIPIENT_SUPPRESSED" })
    .mockRejectedValueOnce({ code: "E_RATE_LIMIT_EXCEEDED" });
  await expect(deliver(send)).resolves.toBe("refused");
  expect(addressees(send)).toEqual(message.recipients);
});

it.each([
  "E_RATE_LIMITED",
  "E_SERVICE_UNAVAILABLE",
  "E_TEMPORARY_FAILURE",
  "E_INTERNAL_SERVER_ERROR",
  "E_DAILY_LIMIT_EXCEEDED",
  "E_RECIPIENT_NOT_ALLOWED",
  "E_RECIPIENT_PLAN_RESTRICTED",
  "E_RECIPIENT_SUPPRESSED",
])("recognizes definite provider refusal %s", async (code) => {
  const send = vi.fn().mockRejectedValue({ code });
  await expect(
    sendProjectionReviewNotice(
      { SEND_EMAIL: { send }, SKILLPLANE_OTP_FROM: sender },
      message,
      running,
    ),
  ).resolves.toBe("refused");
  expect(send).toHaveBeenCalledTimes(2);
});

it("reports missing bindings as a definite refusal", async () => {
  await expect(
    sendProjectionReviewNotice({ SKILLPLANE_OTP_FROM: sender }, message, running),
  ).resolves.toBe("refused");
});

it.each(["test-invalid-sender", `${"a".repeat(255)}@example.test`, "   "])(
  "reports no handover for malformed or blank sender %s",
  async (from) => {
    const send = vi.fn();
    await expect(
      sendProjectionReviewNotice(
        { SEND_EMAIL: { send }, SKILLPLANE_OTP_FROM: from },
        message,
        running,
      ),
    ).resolves.toBe("unsent");
    expect(send).not.toHaveBeenCalled();
  },
);

it("reports no handover when SendFn rejects every recipient", async () => {
  const send = vi.fn();
  await expect(
    deliver(send, { ...message, recipients: ["test-invalid-recipient"] }),
  ).resolves.toBe("unsent");
  expect(send).not.toHaveBeenCalled();
});

it.each([
  ["an upstream error", () => Promise.reject({ code: "E_UPSTREAM" })],
  ["an unknown exception", () => Promise.reject(new Error("test delivery error"))],
  ["a missing message id", () => Promise.resolve({ messageId: "" })],
])("never asks for a repeat after %s for one address", async (_, unknown) => {
  const send = vi
    .fn()
    .mockImplementationOnce(unknown)
    .mockRejectedValueOnce({ code: "E_RATE_LIMITED" });
  await expect(deliver(send)).resolves.toBe("sent");
  expect(addressees(send)).toEqual(message.recipients);
});

it("stops before the next person once the time of the job is over", async () => {
  const controller = new AbortController();
  const send = vi.fn(() => {
    controller.abort();
    return Promise.resolve({ messageId: "test-message" });
  });
  await expect(deliver(send, message, controller.signal)).resolves.toBe("sent");
  expect(addressees(send)).toEqual([message.recipients[0]]);
});

it("reports that nothing was sent when the time was over before the first mail", async () => {
  const send = vi.fn();
  await expect(deliver(send, message, AbortSignal.abort())).resolves.toBe("unsent");
  expect(send).not.toHaveBeenCalled();
});

it("reports that nothing was sent when the mail cannot be written", async () => {
  const send = vi.fn();
  const changes = [{ ...message.changes[0], reviewUrl: "ftp://app.example.test/" }];
  await expect(deliver(send, { ...message, changes })).resolves.toBe("unsent");
  expect(send).not.toHaveBeenCalled();
});
