import { expect, it } from "vitest";
import { renderReviewNoticeEmail } from "./review-notice.js";

const change = {
  skillName: "Test <Skill>",
  proposedBump: "minor" as const,
  reason: "bump_exceeds_limit",
  reviewUrl:
    "https://app.example.test/test-workspace/skills/test-skill/candidates/test-review",
};

it("renders one line per change with the escaped skill name, step, reason, and review link", () => {
  const rendered = renderReviewNoticeEmail([
    change,
    { ...change, skillName: "Second test skill", reason: "test private input" },
    { ...change, skillName: "Third test skill" },
  ]);
  expect(rendered.subject).toBe("3 skill changes are waiting for review");
  const lines = rendered.text
    .split("\n")
    .filter((line) => line.includes("/candidates/"));
  expect(lines).toHaveLength(3);
  expect(lines[0]).toBe(
    `Test <Skill> · minor step · The proposed step exceeds the publishing policy’s maximum · ${change.reviewUrl}`,
  );
  expect(rendered.html).toContain(`href="${change.reviewUrl}">Test &lt;Skill&gt;</a>`);
  expect(rendered.text + rendered.html).not.toMatch(/test private input|\/approve\b/u);
});

it("refuses a review link with an unsafe scheme", () => {
  expect(() =>
    renderReviewNoticeEmail([{ ...change, reviewUrl: "javascript:void(0)" }]),
  ).toThrow("Invalid review notice URL");
});
