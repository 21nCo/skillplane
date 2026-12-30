import { describe, expect, it } from "vitest";
import { parseWorkspaceReviewNotice, reviewNoticeDefault } from "./review-notice.js";

describe("workspace review notice form", () => {
  it("accepts named members, owners and admins, and nobody", () => {
    for (const notice of [
      { recipients: "members", memberIds: ["test-member"] },
      { recipients: "owners_and_admins", memberIds: [] },
      { recipients: "nobody", memberIds: [] },
    ])
      expect(parseWorkspaceReviewNotice(notice)).toEqual(notice);
  });

  it.each([
    { recipients: "test-invalid", memberIds: [] },
    { recipients: "nobody", memberIds: ["test-member"] },
    { recipients: "owners_and_admins" },
    { recipients: "members", memberIds: [] },
    { recipients: "members", memberIds: ["test-member", "test-member"] },
    {
      recipients: "members",
      memberIds: Array.from({ length: 51 }, (_, i) => `test-member-${i}`),
    },
    { recipients: "members", memberIds: ["\u0000"] },
    { recipients: "members", memberIds: ["test-member"], unknown: true },
  ])("refuses invalid review notice forms", (notice) => {
    expect(() => parseWorkspaceReviewNotice(notice)).toThrow(
      expect.objectContaining({
        code: "REVIEW_NOTICE_INVALID",
      }),
    );
  });
});

describe("deployment review notice default", () => {
  it("uses an explicit start instant with the supported recipient mode", () => {
    expect(
      reviewNoticeDefault("owners_and_admins", "2024-02-29T10:00:00.123456+05:30"),
    ).toEqual({
      recipients: "owners_and_admins",
      memberIds: [],
      activeSince: "2024-02-29T10:00:00.123456+05:30",
    });
  });

  it.each([
    [undefined, undefined],
    ["owners_and_admins", undefined],
    [undefined, "2026-01-01T10:00:00Z"],
    ["members", "2026-01-01T10:00:00Z"],
    ["owners_and_admins", "test-invalid-time"],
    ["owners_and_admins", "2026-01-01"],
    ["owners_and_admins", "2026-02-29T10:00:00Z"],
    ["owners_and_admins", "2026-01-01T10:00:00+23:00"],
  ])("disables delivery for incomplete or invalid defaults", (recipients, since) => {
    expect(reviewNoticeDefault(recipients, since)).toBeNull();
  });
});
