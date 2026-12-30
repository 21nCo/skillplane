import { emailShell, escapeHtml, type RenderedEmail } from "./shared.js";

interface ReviewNoticeLine {
  readonly skillName: string;
  readonly proposedBump: "patch" | "minor" | "major" | null;
  readonly reason: string | null;
  readonly reviewUrl: string;
}

const reasons = new Map([
  ["policy_requires_review", "This skill requires review"],
  ["human_principal", "A person submitted the change"],
  ["credential_not_trusted", "The publishing policy requires a trusted credential"],
  ["scope_requirement_not_met", "The credential is missing a required scope"],
  ["bump_exceeds_limit", "The proposed step exceeds the publishing policy’s maximum"],
  ["context_not_allowed", "The publishing policy requires an allowed source context"],
  ["daily_limit_reached", "The daily automatic publication limit has been reached"],
]);

export function renderReviewNoticeEmail(
  changes: readonly ReviewNoticeLine[],
): RenderedEmail {
  const subject =
    changes.length === 1
      ? "1 skill change is waiting for review"
      : `${String(changes.length)} skill changes are waiting for review`;
  const lines = changes.map(({ skillName, proposedBump, reason, reviewUrl }) => {
    const url = new URL(reviewUrl);
    const local =
      url.protocol === "http:" &&
      ["127.0.0.1", "localhost", "[::1]"].includes(url.hostname);
    if ((url.protocol !== "https:" && !local) || url.username || url.password) {
      throw new Error("Invalid review notice URL");
    }
    return {
      name: skillName.replace(/[\r\n]+/gu, " "),
      step: proposedBump ? `${proposedBump} step` : "Step unspecified",
      reason: reasons.get(reason ?? "") ?? "This change needs review",
      url: url.href,
    };
  });
  return {
    subject,
    text: [
      subject,
      "",
      ...lines.map(
        (line) => `${line.name} · ${line.step} · ${line.reason} · ${line.url}`,
      ),
    ].join("\n"),
    html: emailShell(
      subject,
      `
<h1 style="margin:0 0 16px;font-size:25px;line-height:1.25">${escapeHtml(subject)}</h1>
<ul style="margin:0;padding-left:20px;line-height:1.6">${lines
        .map(
          (line) => `
  <li style="margin-bottom:12px"><a href="${escapeHtml(line.url)}">${escapeHtml(line.name)}</a>
    · ${escapeHtml(line.step)} · ${escapeHtml(line.reason)}</li>`,
        )
        .join("")}
</ul>`,
    ),
  };
}
