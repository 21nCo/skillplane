import { render } from "svelte/server";
import { afterEach, expect, it, vi } from "vitest";
import { SkillplaneApiError } from "../../src/lib/api/client.js";
import {
  publishingApi,
  type PublishingApi,
  type SkillPage,
  type WaitingPage,
} from "../../src/lib/publishing/api.js";
import {
  REVIEW_REQUIRED,
  ageText,
  allowedNow,
  capPolicy,
  dayStart,
  keyUseText,
  newSkillText,
  reasonText,
  uniformPolicy,
  useText,
  type SkillUse,
  type StoredWorkspaceRule,
  type WaitingChange,
} from "../../src/lib/publishing/model.js";
import { Publishing } from "../../src/lib/publishing/publishing.svelte.js";
import Questions from "../../src/lib/publishing/Questions.svelte";
import RulePage from "../../src/lib/publishing/RulePage.svelte";
import Sentence from "../../src/lib/publishing/Sentence.svelte";
import WaitingRows from "../../src/lib/publishing/WaitingRows.svelte";
import WorkspaceLine from "../../src/lib/publishing/WorkspaceLine.svelte";
import type { AmendmentPolicy } from "../../src/lib/skills/types.js";

vi.mock("$lib/skills/datafn.js", () => ({}));
vi.mock("$lib/workspaces/store.svelte.js", () => ({
  useWorkspaceStore: () => ({ active: { slug: "test-workspace" } }),
}));

const key = {
  id: "test-key",
  name: "Test agent",
  revokedAt: null,
  expiresAt: null,
  lastUsedAt: null,
};
const addedKey = { ...key, id: "test-second-key", name: "Test second agent" };
const now = "2026-12-29T08:00:00.000Z";
const frame: StoredWorkspaceRule = {
  credentialIds: [key.id],
  maxBump: "minor",
  dailyLimit: 20,
  newSkillPolicy: REVIEW_REQUIRED,
  updatedAt: now,
  updatedBy: "test-owner",
};

const emptyWaiting: WaitingPage = { changes: [], total: 0, nextCursor: null };
const skillPage = (
  skills: readonly SkillUse[],
  total = skills.length,
  nextCursor: string | null = null,
): SkillPage => ({
  skills,
  skillRevision: "test-skill-revision",
  total,
  aboveTotal: skills.filter((skill) => skill.above).length,
  nextCursor,
});

function mockApi(initial: StoredWorkspaceRule | null = frame) {
  let stored = initial;
  return {
    getRule: vi.fn<PublishingApi["getRule"]>(async () => stored),
    getKeys: vi.fn<PublishingApi["getKeys"]>(async () => [key, addedKey]),
    getSkills: vi.fn<PublishingApi["getSkills"]>(async () => skillPage([])),
    getWaiting: vi.fn<PublishingApi["getWaiting"]>(async () => emptyWaiting),
    putRule: vi.fn<PublishingApi["putRule"]>(async ({ rule }) => {
      stored = rule
        ? { ...rule, updatedAt: "2026-12-29T08:01:00.000Z", updatedBy: "test-owner" }
        : null;
      return stored;
    }),
    putPolicy: vi.fn<PublishingApi["putPolicy"]>(async () => undefined),
  };
}

function fault(status: number, code: string) {
  return new SkillplaneApiError(status, {
    code,
    message: code,
    requestId: "test-request",
  });
}

function policyFor(credentialId: string, dailyLimit: number | null): AmendmentPolicy {
  return {
    mode: "trusted_auto_publish",
    rules: [
      {
        credentialId,
        requiredScopes: ["skills:amend", "contexts:read"],
        allowedContextIds: ["test-context"],
        maxBump: "minor",
        dailyLimit,
      },
    ],
  };
}

function skill(
  name: string,
  own: number | null,
  allowed: number | null,
  usedToday = 0,
  credentialId = key.id,
): SkillUse {
  const policy = policyFor(credentialId, own);
  return {
    skillId: `test-${name}`,
    slug: name,
    name,
    policy,
    effectivePolicy: capPolicy(policy, frame),
    above: own === null || own > 20 || credentialId !== key.id,
    usedToday,
    allowedToday: allowed,
    rules: [],
  };
}

afterEach(() => vi.unstubAllGlobals());

it.each(["dailyLimit", "newSkillLimit"] as const)(
  "blocks saving an incomplete %s but accepts an intentionally empty input",
  async (field) => {
    const api = mockApi(null);
    const page = new Publishing(api, "owner");
    await page.load();
    page.edit();
    page.draft.newSkill = "own";
    const previousLimit = page.draft[field];
    const input = { value: "", validity: { badInput: true } as ValidityState };
    const event = new Event("input");
    Object.defineProperty(event, "currentTarget", { value: input });
    page.setLimit(field, event);
    expect(page.draft[field]).toBe(previousLimit);
    expect(page.canSave).toBe(false);
    await page.save();
    expect(api.putRule).not.toHaveBeenCalled();

    input.validity = { badInput: false } as ValidityState;
    page.setLimit(field, event);
    expect(page.draft[field]).toBe("");
    expect(page.canSave).toBe(true);
    await page.save();
    expect(api.putRule).toHaveBeenCalledOnce();
  },
);

it("explains that an existing review-only skill still waits under a workspace rule", async () => {
  const sentence = "A skill whose own rule asks for a review still waits for one.";
  const page = new Publishing(mockApi(frame), "owner");
  await page.load();
  expect(render(Sentence, { props: { page } }).body).toContain(sentence);
  const withoutRule = new Publishing(mockApi(null), "owner");
  await withoutRule.load();
  expect(render(Sentence, { props: { page: withoutRule } }).body).not.toContain(
    sentence,
  );
});

it("sets, changes, removes and reloads the persisted rule with the timestamp it read", async () => {
  const api = mockApi(null);
  const page = new Publishing(api, "owner");
  await page.load();
  expect(page.rule).toBeNull();
  expect(render(Sentence, { props: { page } }).body).toContain(
    "No workspace rule is set.",
  );
  page.edit();
  expect(page.draft.keyIds).toEqual([key.id]);
  await page.save();
  expect(api.putRule.mock.calls[0]?.[0]).toEqual({
    expectedUpdatedAt: null,
    rule: {
      credentialIds: [key.id],
      dailyLimit: 20,
      maxBump: "minor",
      newSkillPolicy: uniformPolicy(frame),
    },
  });
  await page.load();
  expect(page.rule?.dailyLimit).toBe(20);
  const sentence = render(Sentence, { props: { page } }).body;
  expect(sentence).toContain("Test agent");
  expect(sentence).toMatch(/20\s+times a day/u);
  page.edit();
  expect(page.canSave).toBe(false);
  const expectedUpdatedAt = page.rule?.updatedAt;
  page.draft.dailyLimit = "10001";
  expect(page.canSave).toBe(false);
  page.draft.dailyLimit = "9";
  await page.save();
  expect(page.question).toBeNull();
  expect(api.putRule.mock.calls[1]?.[0]).toMatchObject({
    expectedUpdatedAt,
    rule: { dailyLimit: 9 },
  });
  await page.ask("remove");
  await page.confirmRule();
  await page.load();
  expect(page.rule).toBeNull();
  expect(page.notice?.title).toBe("Workspace rule removed");
});

it("keeps the editor and its text after a real conflict, then loads the new rule on request", async () => {
  const api = mockApi();
  api.putRule.mockRejectedValueOnce(fault(409, "PUBLISHING_RULE_CONFLICT"));
  const page = new Publishing(api, "admin");
  await page.load();
  page.edit();
  page.draft.dailyLimit = "10";
  await page.save();
  expect(page.editing).toBe(true);
  expect(page.draft.dailyLimit).toBe("10");
  expect(page.error).toBe("Somebody else changed the workspace rule.");
  expect(page.canSave).toBe(false);

  api.getRule.mockResolvedValueOnce({ ...frame, dailyLimit: 15 });
  await page.load();
  expect(page.rule?.dailyLimit).toBe(15);
  expect(page.ruleConflict).toBe(false);
});

it("repeats the same request and idempotency key after a lost answer", async () => {
  const api = mockApi();
  api.putRule.mockRejectedValueOnce(fault(0, "NETWORK_UNAVAILABLE"));
  const page = new Publishing(api, "owner");
  await page.load();
  page.edit();
  page.draft.dailyLimit = "8";
  await page.save();
  expect(page.editing).toBe(true);
  await page.save();
  expect(api.putRule.mock.calls[1]).toEqual(api.putRule.mock.calls[0]);
  expect(page.rule?.dailyLimit).toBe(8);
});

it.each(["viewer", "editor"])(
  "loads a read-only view for a %s without access to key names",
  async (role) => {
    const api = mockApi();
    api.getKeys.mockRejectedValue(fault(403, "INSUFFICIENT_PERMISSION"));
    const page = new Publishing(api, role);
    await page.load();
    expect(page.status).toBe("ready");
    expect(page.rule).toEqual(frame);
    expect(page.keys).toBeNull();
    expect(page.noKeys).toBe(false);
    expect(page.canManage).toBe(false);
    const html = render(RulePage, { props: { page } }).body;
    expect(html).toContain("Only admins and owners can change it.");
    expect(html).toContain("selected access keys");
    expect(html).not.toContain("Change the rule");
    expect(html).not.toContain("Save rule");
    expect(html).not.toContain("Remove the rule");
    page.edit();
    await page.ask("remove");
    await page.save();
    await page.lower();
    expect(page.editing).toBe(false);
    expect(page.question).toBeNull();
    expect(api.putRule).not.toHaveBeenCalled();
    expect(api.putPolicy).not.toHaveBeenCalled();
  },
);

it("asks before raising and lists skills that gain a higher limit or an added key across pages", async () => {
  const first = skill("test-limit-gain", 40, 20);
  const next = skill("test-key-gain", 2, 0, 0, addedKey.id);
  const extra = skill("test-same", 2, 2);
  const api = mockApi();
  api.getSkills.mockImplementation(async (view, cursor) =>
    view === "above"
      ? skillPage([])
      : cursor
        ? skillPage([next, extra], 3)
        : skillPage([first], 3, "test-next"),
  );
  const page = new Publishing(api, "owner");
  await page.load();
  page.edit();
  page.draft.dailyLimit = "50";
  page.toggleKey(addedKey.id);
  await page.save();
  expect(page.question).toBe("raise");
  expect(page.raised).toContainEqual({
    field: "Each skill, each day",
    before: "20",
    after: "50",
  });
  expect(page.questionRows.map((row) => row.name)).toEqual([first.name, next.name]);
  expect(api.putRule).not.toHaveBeenCalled();
  await page.confirmRule();
  expect(page.rule?.dailyLimit).toBe(50);
});

it("restarts a confirmation when its pages describe different skill revisions", async () => {
  const api = mockApi();
  const first = {
    ...skillPage([skill("first", 40, 20)], 2, "test-next"),
    skillRevision: "first",
  };
  const second = {
    ...skillPage([skill("second", 40, 20)], 2),
    skillRevision: "changed",
  };
  api.getSkills.mockImplementation(async (_view, cursor) => (cursor ? second : first));
  const page = new Publishing(api, "owner");
  await page.load();
  api.getSkills.mockClear();
  await page.ask("remove");
  await page.confirmRule();
  expect(api.getSkills.mock.calls.map(([, cursor]) => cursor)).toEqual([
    null,
    "test-next",
    null,
    "test-next",
  ]);
  expect(page.questionReady).toBe(false);
  expect(page.error).toContain("list of skills changed");
  expect(api.putRule).not.toHaveBeenCalled();
});

it("shows the next UTC day boundary in +05:30 and behind UTC, with UTC beside the limit", () => {
  const date = new Date(now);
  expect(dayStart(date, "Asia/Kolkata")).toBe("05:30");
  expect(dayStart(date, "America/Los_Angeles")).toBe("16:00");
  expect(useText(5, 5, dayStart(date, "Asia/Kolkata"))).toBe(
    "5 of 5 today, again from 05:30 (00:00 UTC)",
  );
  expect(useText(5, 5, dayStart(date, "America/Los_Angeles"))).toBe(
    "5 of 5 today, again from 16:00 (00:00 UTC)",
  );
});

it("keeps API usage order, effective totals and unlimited or over-limit wording", async () => {
  const rows = [
    skill("test-full", 5, 5, 11),
    skill("test-low", 20, 20, 1),
    skill("test-unlimited", null, null, 38),
  ];
  const api = mockApi();
  api.getSkills.mockImplementation(async (view, cursor) =>
    view === "above"
      ? skillPage([])
      : cursor
        ? skillPage(rows.slice(1), 3)
        : skillPage(rows.slice(0, 1), 3, "test-next"),
  );
  const page = new Publishing(api, "owner");
  await page.load();
  expect(page.use.skills).toEqual(rows.slice(0, 1));
  expect(page.use.total).toBe(3);
  expect(api.getSkills).not.toHaveBeenCalledWith("use", "test-next");
  await page.more("use");
  expect(page.use.skills).toEqual(rows);
  expect(useText(11, 5, "05:30")).toBe(
    "11 today, limit 5, again from 05:30 (00:00 UTC)",
  );
  expect(useText(1, 20)).toBe("1 of 20 today");
  expect(useText(38, null)).toBe("38 today, no daily limit");
});

it("lowers every above-page skill in sequence, keeps the shown policies and names failures", async () => {
  const rows = ["test-lowered", "test-conflict", "test-failed", "test-other"].map(
    (name) => skill(name, 40, 20),
  );
  const api = mockApi();
  api.getSkills.mockImplementation(async (view, cursor) =>
    view === "use"
      ? skillPage([])
      : cursor
        ? skillPage(rows.slice(1), rows.length)
        : skillPage(rows.slice(0, 1), rows.length, "test-next"),
  );
  const page = new Publishing(api, "admin");
  await page.load();
  await page.ask("lower");
  expect(page.questionRows).toEqual(rows);
  expect(api.getSkills).toHaveBeenLastCalledWith("above", "test-next", 100);

  let finishFirst: () => void = () => undefined;
  api.putPolicy
    .mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          finishFirst = resolve;
        }),
    )
    .mockRejectedValueOnce(fault(409, "AMENDMENT_POLICY_CONFLICT"))
    .mockRejectedValueOnce(fault(503, "TEST_UNAVAILABLE"));
  const lowering = page.lower();
  await vi.waitFor(() => expect(api.putPolicy).toHaveBeenCalledTimes(1));
  finishFirst();
  await lowering;
  expect(
    api.putPolicy.mock.calls.map(([id, policy, expectedPolicy]) => [
      id,
      policy,
      expectedPolicy,
    ]),
  ).toEqual(rows.map((row) => [row.skillId, row.effectivePolicy, row.policy]));
  expect(page.lowered).toEqual([rows[0]?.name, rows[3]?.name]);
  expect(page.leftAlone).toEqual([rows[1]?.name]);
  expect(page.failed).toEqual([rows[2]?.name]);
  expect(page.questionRows).toEqual([rows[2]]);
  expect(page.question).toBe("lower");

  await page.lower();
  expect(api.putPolicy.mock.calls[4]).toEqual(api.putPolicy.mock.calls[2]);
  expect(page.leftAlone).toEqual([rows[1]?.name]);
  expect(page.question).toBeNull();
});

it("provides the waiting total, oldest-first rows, service review URLs and recorded reasons", async () => {
  const change: WaitingChange = {
    reviewId: "test-review",
    skill: { id: "test-skill", name: "Test skill", slug: "test-skill" },
    summary: "Test review summary",
    proposedBump: "major",
    reason: "bump_exceeds_limit",
    maxBump: "patch",
    limit: null,
    sender: { name: null },
    createdAt: "2026-12-29T05:00:00.000Z",
    reviewUrl:
      "https://example.test/test-workspace/skills/test-skill/candidates/test-review",
    canPublish: false,
  };
  const next = {
    ...change,
    reviewId: "test-second-review",
    createdAt: now,
    canPublish: true,
    reason: "human_principal",
  };
  const api = mockApi();
  api.getWaiting
    .mockResolvedValueOnce({ changes: [change], nextCursor: "test-next", total: 2 })
    .mockResolvedValueOnce({ changes: [next], nextCursor: null, total: 2 });
  const page = new Publishing(api, "admin");
  await page.load();
  expect(page.waiting.total).toBe(2);
  expect(page.waiting.changes[0]?.reviewUrl).toBe(change.reviewUrl);
  expect(page.waiting.changes[0]?.canPublish).toBe(false);
  expect(reasonText(change)).toBe("A major change. The rule ended at patch");
  expect(ageText(change.createdAt, Date.parse(now))).toBe("3 hours");
  await page.more("waiting");
  expect(page.waiting.changes).toEqual([change, next]);
  const html = render(WaitingRows, { props: { changes: page.waiting.changes } }).body;
  expect(html).toContain(`href="${change.reviewUrl}"`);
  expect(html).toContain('aria-label="Open the change to Test skill"');
  expect(html).toContain('aria-label="Review the change to Test skill"');
  expect(reasonText(next)).toBe("Sent by a person");
  await page.load();
  expect(page.waiting).toEqual(emptyWaiting);
  expect(render(RulePage, { props: { page } }).body).toContain("Nothing waits.");
});

it("starts a list from the top when the mark for its next rows has ended", async () => {
  const [old, fresh] = [skill("test-old", 5, 5), skill("test-fresh", 5, 5)];
  const api = mockApi();
  const page = new Publishing(api, "admin");
  api.getSkills.mockResolvedValueOnce(skillPage([old], 2, "test-ended"));
  await page.load();
  api.getSkills
    .mockRejectedValueOnce(fault(400, "CURSOR_INVALID"))
    .mockResolvedValueOnce(skillPage([fresh], 2, "test-new"));
  await page.more("use");
  expect(page.use).toEqual(skillPage([fresh], 2, "test-new"));
  expect(page.listError?.text).toContain("starts from the top again");
  api.getSkills.mockResolvedValueOnce(skillPage([old], 2));
  await page.more("use");
  expect(api.getSkills).toHaveBeenLastCalledWith("use", "test-new");
  expect(page.use.skills).toEqual([fresh, old]);
  expect(page.listError).toBeNull();
});

it("asks for 100 skills at a time only when a question needs all of them", async () => {
  const fetch = vi
    .fn<typeof globalThis.fetch>()
    .mockImplementation(
      async () => new Response(JSON.stringify({ ok: true, data: skillPage([]) })),
    );
  vi.stubGlobal("fetch", fetch);
  const api = publishingApi("test-workspace");
  await api.getSkills("use", null);
  await api.getSkills("above", "test-next", 100);
  expect(fetch.mock.calls.map(([url]) => url)).toEqual([
    "/api/v1/workspaces/test-workspace/publishing-rule/skills?view=use",
    "/api/v1/workspaces/test-workspace/publishing-rule/skills?view=above&limit=100&cursor=test-next",
  ]);
});

it("reads key names from agent credentials and exposes no credential mutation", async () => {
  const fetch = vi
    .fn<typeof globalThis.fetch>()
    .mockResolvedValue(
      new Response(JSON.stringify({ ok: true, data: { servicePrincipals: [key] } })),
    );
  vi.stubGlobal("fetch", fetch);
  const api = publishingApi("test-workspace");
  expect(Object.keys(api).sort()).toEqual([
    "getKeys",
    "getRule",
    "getSkills",
    "getWaiting",
    "putPolicy",
    "putRule",
  ]);
  await expect(api.getKeys()).resolves.toEqual([key]);
  expect(fetch).toHaveBeenCalledExactlyOnceWith(
    "/api/v1/workspaces/test-workspace/service-principals",
    expect.objectContaining({ method: "GET" }),
  );
});

it("names a revoked key in the rule and excludes it from the choices", async () => {
  const api = mockApi();
  api.getKeys.mockResolvedValueOnce([{ ...key, revokedAt: now }, addedKey]);
  const page = new Publishing(api, "owner");
  await page.load();
  expect(render(Sentence, { props: { page } }).body).toContain("Test agent’ (revoked)");
  expect(page.activeKeys).toEqual([addedKey]);
  page.edit();
  expect(page.draft.keyIds).toEqual([key.id]);
});

it("names an expired key in the rule and lets a manager take it out", async () => {
  const api = mockApi({ ...frame, credentialIds: [key.id, addedKey.id] });
  api.getKeys.mockResolvedValueOnce([
    { ...key, expiresAt: "2020-01-01T00:00:00.000Z" },
    addedKey,
  ]);
  const page = new Publishing(api, "admin");
  await page.load();
  expect(render(Sentence, { props: { page } }).body).toContain("Test agent’ (expired)");
  page.edit();
  expect(page.unusableKeyIds).toEqual([key.id]);
  expect(render(RulePage, { props: { page } }).body).toContain("Remove unusable keys");
  page.dropUnusableKeys();
  expect(page.next.credentialIds).toEqual([addedKey.id]);
  expect(page.canSave).toBe(true);
});

it("keeps save closed until something changes, whatever order the stored policy has", async () => {
  // The database returns the fields of a stored policy in its own order.
  const newSkillPolicy: AmendmentPolicy = {
    rules: [
      {
        maxBump: "minor",
        dailyLimit: 20,
        credentialId: key.id,
        requiredScopes: ["skills:amend"],
        allowedContextIds: [],
      },
    ],
    mode: "trusted_auto_publish",
  };
  const page = new Publishing(mockApi({ ...frame, newSkillPolicy }), "owner");
  await page.load();
  page.edit();
  expect(page.canSave).toBe(false);
  page.draft.dailyLimit = "10";
  expect(page.canSave).toBe(true);
});

it("offers a start below the workspace rule and keeps a stricter start that was set", async () => {
  const page = new Publishing(
    mockApi({ ...frame, newSkillPolicy: uniformPolicy(frame) }),
    "owner",
  );
  await page.load();
  page.edit();
  expect(page.draft).toMatchObject({ newSkillBump: "patch", newSkillLimit: "5" });
  const own = uniformPolicy(frame, { maxBump: "minor", dailyLimit: 7 });
  const stricter = new Publishing(mockApi({ ...frame, newSkillPolicy: own }), "owner");
  await stricter.load();
  stricter.edit();
  expect(stricter.draft).toMatchObject({ newSkillBump: "minor", newSkillLimit: "7" });
});

it("tells how long ago a key was used and which key a mixed start belongs to", () => {
  const used = { ...key, lastUsedAt: "2026-12-29T03:00:00.000Z" };
  const at = Date.parse(now);
  expect(keyUseText(used, false, at)).toBe("Waits for a person, used 5 hours ago");
  expect(keyUseText(used, true, at)).toBe(
    "Publishes by itself, used 5 hours ago. Choose to stop",
  );
  expect(keyUseText(key, false, at)).toBe("Waits for a person");
  const rule = {
    ...frame,
    credentialIds: [key.id, addedKey.id],
    newSkillPolicy: uniformPolicy(frame),
  };
  expect(newSkillText(rule, [key, addedKey])).toBe(
    "‘Test agent’ · Up to minor, 20 a day",
  );
});

it("shows the skills without a key only when something was published today", async () => {
  const body = async (used: number) => {
    const api = mockApi();
    api.getKeys.mockResolvedValue([]);
    api.getSkills.mockImplementation(async (view) =>
      view === "use" ? skillPage([skill("test-skill", 5, 0, used)]) : skillPage([]),
    );
    const page = new Publishing(api, "owner");
    await page.load();
    return render(RulePage, { props: { page } }).body;
  };
  expect(await body(0)).not.toContain("Published today");
  expect(await body(2)).toContain("Published today");
});

it("writes the rule in effect on a skill page inside the sentence", () => {
  const own = policyFor(key.id, 50);
  const props = {
    own,
    effective: capPolicy(own, frame),
    workspaceRule: frame,
    keys: [key],
  };
  expect(render(WorkspaceLine, { props }).body).toContain("up to minor, 20 a day");
});

it.each(["admin", "owner"])(
  "offers an %s a retry when the key list cannot be read",
  async (role) => {
    const api = mockApi();
    api.getKeys.mockRejectedValueOnce(fault(503, "SERVICE_UNAVAILABLE"));
    const page = new Publishing(api, role);
    await page.load();
    expect(page.status).toBe("failed");
    await page.load();
    expect(page.status).toBe("ready");
    page.edit();
    expect(page.editing).toBe(true);
  },
);

it("shows a skill-wide increase even when each key's effective limit stays the same", async () => {
  const initial = { ...frame, credentialIds: [key.id, addedKey.id], dailyLimit: 5 };
  const policy = uniformPolicy({ ...initial, dailyLimit: 4 });
  const row = { ...skill("test-two-keys", 4, 5), policy, effectivePolicy: policy };
  const api = mockApi(initial);
  api.getSkills.mockImplementation(async (view) =>
    skillPage(view === "use" ? [row] : []),
  );
  const page = new Publishing(api, "owner");
  await page.load();
  page.edit();
  page.draft.dailyLimit = "6";
  await page.save();
  expect(page.questionRows).toEqual([row]);
});

it("names every skill that gains room when the rule goes, also when only its total was capped", async () => {
  const rule = { ...frame, credentialIds: [key.id, addedKey.id] };
  const policy = uniformPolicy(rule);
  const total = { ...skill("test-total", 20, 20), policy, effectivePolicy: policy };
  const capped = skill("test-capped", 40, 20);
  const same = skill("test-same", 2, 2);
  const api = mockApi(rule);
  api.getSkills.mockImplementation(async (view) =>
    skillPage(view === "above" ? [capped] : [total, capped, same]),
  );
  const page = new Publishing(api, "owner");
  await page.load();
  await page.ask("remove");
  expect(page.questionRows).toEqual([total, capped]);
});

it.each([
  [["Release notes"], "Release notes"],
  [["Release notes", "SQL review"], "Release notes and SQL review"],
  [
    ["Release notes", "Meeting summary", "SQL review"],
    "Release notes, Meeting summary and SQL review",
  ],
])(
  "names %j as a list in the question about removing the rule",
  async (names, text) => {
    const rows = names.map((name) => skill(name, 40, 20));
    const api = mockApi();
    api.getSkills.mockResolvedValue(skillPage(rows));
    const page = new Publishing(api, "owner");
    await page.load();
    await page.ask("remove");
    const html = render(Questions, { props: { page } }).body.replace(/\s+/g, " ");
    expect(html).toContain(`${text} would then be allowed more than now.`);
  },
);

it("lowers nothing more by a workspace rule that somebody changed meanwhile", async () => {
  const rows = [skill("test-first", 40, 20), skill("test-second", 40, 20)];
  const api = mockApi();
  api.getSkills.mockImplementation(async (view) =>
    skillPage(view === "above" ? rows : []),
  );
  const page = new Publishing(api, "owner");
  await page.load();
  await page.ask("lower");
  api.putPolicy.mockImplementationOnce(async () => {
    api.getRule.mockResolvedValue({
      ...frame,
      dailyLimit: 50,
      updatedAt: "2026-12-29T08:02:00.000Z",
    });
  });
  await page.lower();
  expect(api.putPolicy).toHaveBeenCalledTimes(1);
  expect(page.lowered).toEqual(["test-first"]);
  expect(page.ruleConflict).toBe(true);
  expect(page.error).toBe("Somebody else changed the workspace rule.");
  await page.lower();
  expect(api.putPolicy).toHaveBeenCalledTimes(1);
  await page.load();
  expect(page.question).toBeNull();
  expect(page.rule?.dailyLimit).toBe(50);
});

it("counts the room of the keys that are left when another key published before them", () => {
  const usage = (used: number, allowed: number | null, index = 0) => ({
    index,
    credentialId: key.id,
    maxBump: "minor" as const,
    used,
    allowed,
  });
  const row = (
    usedToday: number,
    allowed: number | null,
    ...rules: SkillUse["rules"]
  ) => ({ ...skill("test-room", allowed, allowed, usedToday), rules });
  expect(allowedNow(row(3, 3, usage(0, 3)), 20)).toBe(6);
  expect(allowedNow(row(2, 3, usage(0, 3)), 20)).toBe(5);
  expect(allowedNow(row(3, 3, usage(0, 3)), 4)).toBe(4);
  expect(allowedNow(row(3, 3, usage(3, 3)), 20)).toBe(3);
  expect(allowedNow(row(11, 5, usage(11, 5)), 20)).toBe(5);
  expect(allowedNow(row(20, 20, usage(20, null)), 20)).toBe(20);
  expect(allowedNow(row(3, 5, usage(3, 2), usage(3, 3, 1)), 20)).toBe(3);
  expect(allowedNow(row(2, 10, usage(2, 5), usage(0, 5, 1)), 20)).toBe(10);
  expect(allowedNow(row(38, null, usage(38, null)), null)).toBeNull();
  expect(allowedNow(row(3, 0), 20)).toBe(0);
});

it("shows no reached limit while another key of the skill still has room", async () => {
  const replaced = {
    ...skill("test-replaced", 3, 3, 3),
    rules: [
      {
        index: 0,
        credentialId: key.id,
        maxBump: "minor" as const,
        used: 0,
        allowed: 3,
      },
    ],
  };
  const api = mockApi();
  api.getSkills.mockImplementation(async (view) =>
    skillPage(view === "use" ? [replaced] : []),
  );
  const page = new Publishing(api, "owner");
  await page.load();
  const html = render(RulePage, { props: { page } }).body;
  expect(html).not.toContain("Limit reached");
  expect(html).toContain("3 of 6 today");
});

it("excludes expired keys even when a key previously had unlimited capacity", () => {
  const row = skill("test-expired-capacity", 5, 5, 1);
  const active = {
    index: 0,
    credentialId: key.id,
    maxBump: "minor" as const,
    used: 1,
    allowed: 5,
    active: true,
  };
  const ended = {
    index: 1,
    credentialId: "test-ended",
    maxBump: "patch" as const,
    used: 0,
    allowed: null,
    active: false,
  };
  expect(allowedNow({ ...row, allowedToday: null, rules: [active, ended] }, null)).toBe(
    5,
  );
  expect(allowedNow({ ...row, allowedToday: null, rules: [ended] }, null)).toBe(0);
});
