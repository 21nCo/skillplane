import { SkillplaneApiError } from "$lib/api/client.js";
import type { SemanticBump } from "$lib/skills/types.js";
import type {
  PublishingApi,
  RuleWrite,
  SkillPage,
  SkillView,
  WaitingPage,
} from "./api.js";
import {
  REVIEW_REQUIRED,
  canChangeRule,
  capPolicy,
  isActiveKey,
  policyRules,
  raises,
  sameContent,
  skillGains,
  startingMode,
  uniformPolicy,
  type AccessKey,
  type NewSkillStart,
  type SkillUse,
  type StoredWorkspaceRule,
  type WaitingChange,
  type WorkspaceLimit,
  type WorkspaceRule,
} from "./model.js";

interface Draft {
  keyIds: readonly string[];
  maxBump: SemanticBump;
  dailyLimit: string;
  dailyLimitBadInput: boolean;
  newSkill: NewSkillStart;
  newSkillBump: SemanticBump;
  newSkillLimit: string;
  newSkillLimitBadInput: boolean;
}

type Question = "raise" | "lower" | "remove";
export type List = SkillView | "waiting";
interface LowerAttempt {
  row: SkillUse;
  key: string;
}

const FIRST_RULE: WorkspaceLimit = {
  credentialIds: [],
  maxBump: "minor",
  dailyLimit: 20,
};
const EMPTY_SKILLS: SkillPage = {
  skills: [],
  skillRevision: "",
  total: 0,
  aboveTotal: 0,
  nextCursor: null,
};
const EMPTY_WAITING: WaitingPage = { changes: [], total: 0, nextCursor: null };
const limitText = (value: number | null) => (value === null ? "" : String(value));
const limitNumber = (value: string) => (value.trim() ? Number(value) : null);

function limitError(value: string, badInput: boolean): string | undefined {
  if (badInput) return "Enter a whole number from 1.";
  const number = limitNumber(value);
  if (number === null) return undefined;
  if (!Number.isInteger(number) || number < 1) return "Enter a whole number from 1.";
  if (number > 10_000) return "Enter a number no greater than 10,000.";
}

function draftOf(rule: StoredWorkspaceRule | null, firstKey?: AccessKey): Draft {
  const limit = rule ?? FIRST_RULE;
  const own =
    rule && startingMode(rule) === "own"
      ? policyRules(rule.newSkillPolicy)[0]
      : undefined;
  return {
    keyIds: rule ? [...rule.credentialIds] : firstKey ? [firstKey.id] : [],
    maxBump: limit.maxBump,
    dailyLimit: limitText(limit.dailyLimit),
    dailyLimitBadInput: false,
    newSkill: rule ? startingMode(rule) : "workspace",
    newSkillBump: own?.maxBump ?? "patch",
    newSkillLimit: own ? limitText(own.dailyLimit) : "5",
    newSkillLimitBadInput: false,
  };
}

function writeFields(rule: WorkspaceRule): WorkspaceRule {
  const { credentialIds, maxBump, dailyLimit, newSkillPolicy } = rule;
  return { credentialIds, maxBump, dailyLimit, newSkillPolicy };
}

function conflict(error: unknown, code: string) {
  return (
    error instanceof SkillplaneApiError && error.status === 409 && error.code === code
  );
}

function message(error: unknown, fallback: string) {
  return error instanceof Error ? error.message : fallback;
}

function mergeRows<T>(rows: readonly T[], more: readonly T[], id: (row: T) => string) {
  return [...new Map([...rows, ...more].map((row) => [id(row), row])).values()];
}

export class Publishing {
  readonly canManage: boolean;
  status = $state<"loading" | "failed" | "ready">("loading");
  rule = $state.raw<StoredWorkspaceRule | null>(null);
  keys = $state.raw<readonly AccessKey[] | null>(null);
  use = $state.raw<SkillPage>(EMPTY_SKILLS);
  above = $state.raw<SkillPage>(EMPTY_SKILLS);
  waiting = $state.raw<WaitingPage>(EMPTY_WAITING);
  editing = $state(false);
  draft = $state<Draft>(draftOf(null));
  question = $state<Question | null>(null);
  questionRows = $state.raw<readonly SkillUse[]>([]);
  questionReady = $state(false);
  busy = $state(false);
  loadingList = $state<List | null>(null);
  listError = $state<{ list: List; text: string } | null>(null);
  refreshError = $state<string | null>(null);
  error = $state<string | null>(null);
  ruleConflict = $state(false);
  notice = $state<{ title: string; message: string; tone: "success" } | null>(null);
  leftAlone = $state.raw<readonly string[]>([]);
  lowered = $state.raw<readonly string[]>([]);
  failed = $state.raw<readonly string[]>([]);
  private pendingRule: { body: RuleWrite; key: string } | null = null;
  private questionRevision: string | undefined;
  private pendingLower: readonly LowerAttempt[] = [];

  constructor(
    private readonly api: PublishingApi,
    role: string,
  ) {
    this.canManage = canChangeRule(role);
  }

  async load() {
    if (this.busy || this.loadingList) return;
    this.status = "loading";
    try {
      const [rule, keys, use, above, waiting] = await Promise.all([
        this.api.getRule(),
        this.api.getKeys().catch((error: unknown) => {
          // Without the names a reader still gets the page; a manager could change nothing.
          if (this.canManage) throw error;
          return null;
        }),
        this.api.getSkills("use", null),
        this.api.getSkills("above", null),
        this.api.getWaiting(null),
      ]);
      this.rule = rule;
      this.keys = keys;
      this.use = use;
      this.above = above;
      this.waiting = waiting;
      this.clearQuestion();
      this.pendingRule = null;
      this.ruleConflict = false;
      this.reset();
      this.refreshError = null;
      this.listError = null;
      this.status = "ready";
    } catch {
      this.status = "failed";
    }
  }

  get activeKeys() {
    return this.keys?.filter((key) => isActiveKey(key)) ?? [];
  }

  /** Revoked or expired keys in the draft; the key menu does not offer them. */
  get unusableKeyIds() {
    return this.draft.keyIds.filter((id) =>
      this.keys?.some((key) => key.id === id && !isActiveKey(key)),
    );
  }

  dropUnusableKeys() {
    if (this.busy || !this.editing) return;
    const unusable = this.unusableKeyIds;
    this.draft.keyIds = this.draft.keyIds.filter((id) => !unusable.includes(id));
  }

  get noKeys() {
    return this.keys !== null && this.activeKeys.length === 0;
  }

  get customStart() {
    return this.rule !== null && startingMode(this.rule) === "custom";
  }

  get next(): WorkspaceRule {
    const frame: WorkspaceLimit = {
      credentialIds: [...this.draft.keyIds],
      maxBump: this.draft.maxBump,
      dailyLimit: limitNumber(this.draft.dailyLimit),
    };
    const newSkillPolicy =
      this.draft.newSkill === "workspace"
        ? uniformPolicy(frame)
        : this.draft.newSkill === "own"
          ? uniformPolicy(frame, {
              maxBump: this.draft.newSkillBump,
              dailyLimit: limitNumber(this.draft.newSkillLimit),
            })
          : this.draft.newSkill === "custom" && this.rule
            ? capPolicy(this.rule.newSkillPolicy, frame)
            : REVIEW_REQUIRED;
    return { ...frame, newSkillPolicy };
  }

  setLimit(field: "dailyLimit" | "newSkillLimit", event: Event) {
    const input = event.currentTarget as HTMLInputElement;
    if (!input.validity.badInput) this.draft[field] = input.value;
    this.draft[`${field}BadInput`] = input.validity.badInput;
  }

  get limitError() {
    return limitError(this.draft.dailyLimit, this.draft.dailyLimitBadInput);
  }

  get startingLimitError() {
    return limitError(this.draft.newSkillLimit, this.draft.newSkillLimitBadInput);
  }

  get canSave() {
    return (
      this.canManage &&
      this.editing &&
      !this.busy &&
      !this.loadingList &&
      !this.ruleConflict &&
      this.draft.keyIds.length > 0 &&
      this.draft.keyIds.length <= 50 &&
      !this.limitError &&
      (this.draft.newSkill !== "own" || !this.startingLimitError) &&
      (!this.rule || !sameContent(this.next, writeFields(this.rule)))
    );
  }

  get raised() {
    return this.rule ? raises(this.rule, this.next, this.keys ?? []) : [];
  }

  toggleKey(id: string) {
    if (this.busy || !this.editing || !this.activeKeys.some((key) => key.id === id))
      return;
    this.draft.keyIds = this.draft.keyIds.includes(id)
      ? this.draft.keyIds.filter((entry) => entry !== id)
      : this.draft.keyIds.length < 50
        ? [...this.draft.keyIds, id]
        : this.draft.keyIds;
  }

  reset() {
    if (this.busy) return;
    this.draft = draftOf(this.rule, this.activeKeys[0]);
    this.editing = false;
    if (!this.ruleConflict) this.error = null;
  }

  edit() {
    if (!this.canManage || this.busy || this.noKeys || this.keys === null) return;
    this.reset();
    this.editing = true;
  }

  async more(list: List) {
    const cursor = this[list].nextCursor;
    if (!cursor || this.busy || this.loadingList || this.question) return;
    this.loadingList = list;
    this.listError = null;
    try {
      if (list === "waiting") {
        const page = await this.api.getWaiting(cursor);
        this.waiting = {
          ...page,
          changes: mergeRows(
            this.waiting.changes,
            page.changes,
            (row: WaitingChange) => row.reviewId,
          ),
        };
      } else {
        const page = await this.api.getSkills(list, cursor);
        this[list] = {
          ...page,
          skills: mergeRows(
            this[list].skills,
            page.skills,
            (row: SkillUse) => row.skillId,
          ),
        };
      }
    } catch (error) {
      this.listError = { list, text: message(error, "More rows could not be loaded.") };
      if (error instanceof SkillplaneApiError && error.code === "CURSOR_INVALID")
        await this.startAgain(list);
    } finally {
      this.loadingList = null;
    }
  }

  /** The mark for the next rows ends after a while. The list then starts with new rows. */
  private async startAgain(list: List) {
    try {
      if (list === "waiting") this.waiting = await this.api.getWaiting(null);
      else this[list] = await this.api.getSkills(list, null);
      this.listError = {
        list,
        text: "The list was open for a long time. It starts from the top again.",
      };
    } catch {
      // The first message stays, and the button can be used again.
    }
  }

  private async allSkills(
    view: SkillView,
    retry = true,
  ): Promise<{
    skills: readonly SkillUse[];
    revision: string | undefined;
  }> {
    let skills: readonly SkillUse[] = [];
    let cursor: string | null = null;
    let revision: string | undefined;
    do {
      const page = await this.api.getSkills(view, cursor, 100);
      if (view === "use" && revision !== undefined && page.skillRevision !== revision) {
        if (retry) return this.allSkills(view, false);
        throw new Error("The list of skills changed. Load it again before confirming.");
      }
      revision = page.skillRevision;
      skills = mergeRows(skills, page.skills, (row) => row.skillId);
      cursor = page.nextCursor;
    } while (cursor);
    return { skills, revision };
  }

  async save() {
    if (!this.canSave || this.question) return;
    if (this.raised.length) await this.ask("raise");
    else await this.write(this.next);
  }

  async ask(question: Question) {
    if (
      !this.canManage ||
      !this.rule ||
      this.ruleConflict ||
      this.busy ||
      this.loadingList
    )
      return;
    this.question = question;
    this.questionReady = false;
    this.busy = true;
    this.error = null;
    try {
      const { skills: rows, revision } = await this.allSkills(
        question === "lower" ? "above" : "use",
      );
      this.questionRevision = revision;
      this.questionRows =
        question === "lower"
          ? rows
          : rows.filter((row) =>
              skillGains(row, question === "remove" ? null : this.next),
            );
      if (question === "lower") {
        this.pendingLower = rows.map((row) => ({ row, key: crypto.randomUUID() }));
        this.lowered = [];
        this.leftAlone = [];
        this.failed = [];
      }
      this.questionReady = true;
    } catch (error) {
      this.error = message(error, "The skills for this change could not be loaded.");
    } finally {
      this.busy = false;
    }
  }

  private clearQuestion() {
    this.question = null;
    this.questionRows = [];
    this.questionRevision = undefined;
    this.questionReady = false;
    this.pendingLower = [];
  }

  closeQuestion() {
    if (this.busy) return;
    this.clearQuestion();
    if (!this.ruleConflict) this.error = null;
  }

  async confirmRule() {
    if (!this.questionReady || !this.questionRevision) return;
    if (this.question === "remove") await this.write(null);
    if (this.question === "raise" && this.canSave) await this.write(this.next);
  }

  private async write(rule: WorkspaceRule | null) {
    if (!this.canManage || this.busy || this.ruleConflict) return;
    const body = {
      rule,
      expectedUpdatedAt: this.rule?.updatedAt ?? null,
      ...(this.questionRevision
        ? { expectedSkillRevision: this.questionRevision }
        : {}),
    };
    const pending = this.pendingRule;
    const attempt =
      pending && JSON.stringify(pending.body) === JSON.stringify(body)
        ? pending
        : { body, key: crypto.randomUUID() };
    this.pendingRule = attempt;
    this.busy = true;
    this.error = null;
    try {
      this.rule = await this.api.putRule(attempt.body, attempt.key);
      this.pendingRule = null;
      this.clearQuestion();
      this.editing = false;
      this.leftAlone = [];
      this.lowered = [];
      this.failed = [];
      this.notice = rule
        ? {
            title: "Rule saved",
            message: "It counts from the next change on.",
            tone: "success",
          }
        : {
            title: "Workspace rule removed",
            message: "Each skill’s own rule counts again.",
            tone: "success",
          };
      await this.readSkillLists();
    } catch (error) {
      if (conflict(error, "PUBLISHING_RULE_CONFLICT")) {
        this.ruleConflict = true;
        this.error = "Somebody else changed the workspace rule.";
      } else {
        if (conflict(error, "PUBLISHING_CONFIRMATION_CONFLICT"))
          this.questionReady = false;
        this.error = message(error, "The publishing rule could not be saved.");
      }
    } finally {
      this.busy = false;
    }
  }

  async lower() {
    if (
      !this.canManage ||
      this.busy ||
      this.ruleConflict ||
      this.question !== "lower" ||
      !this.pendingLower.length
    )
      return;
    this.busy = true;
    this.error = null;
    const failed: LowerAttempt[] = [];
    const lowered = [...this.lowered];
    const leftAlone = [...this.leftAlone];
    for (const [index, attempt] of this.pendingLower.entries()) {
      const { row, key } = attempt;
      try {
        // The new policy comes from the rule that was read; another rule may allow more.
        if ((await this.api.getRule())?.updatedAt !== this.rule?.updatedAt) {
          this.ruleConflict = true;
          failed.push(...this.pendingLower.slice(index));
          break;
        }
        await this.api.putPolicy(row.skillId, row.effectivePolicy, row.policy, key);
        lowered.push(row.name);
      } catch (error) {
        if (conflict(error, "AMENDMENT_POLICY_CONFLICT")) leftAlone.push(row.name);
        else failed.push(attempt);
      }
    }
    this.lowered = lowered;
    this.leftAlone = leftAlone;
    this.failed = failed.map(({ row }) => row.name);
    this.pendingLower = failed;
    this.questionRows = failed.map(({ row }) => row);
    if (this.ruleConflict) {
      this.error = "Somebody else changed the workspace rule.";
    } else if (failed.length) {
      this.error = `Could not lower ${this.failed.join(", ")}.`;
    } else {
      this.clearQuestion();
      if (!leftAlone.length) {
        this.notice = {
          title: `${String(lowered.length)} ${lowered.length === 1 ? "skill" : "skills"} lowered`,
          message: lowered.join(", "),
          tone: "success",
        };
      }
    }
    await this.readSkillLists();
    this.busy = false;
  }

  async refreshSkills() {
    if (this.busy || this.loadingList) return;
    this.busy = true;
    await this.readSkillLists();
    this.busy = false;
  }

  private async readSkillLists() {
    this.refreshError = null;
    try {
      const [use, above] = await Promise.all([
        this.api.getSkills("use", null),
        this.api.getSkills("above", null),
      ]);
      this.use = use;
      this.above = above;
      this.listError = null;
    } catch {
      this.refreshError = "The skill lists could not be refreshed.";
    }
  }
}
