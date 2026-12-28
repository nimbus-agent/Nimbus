import type { Database } from "bun:sqlite";
import { serviceCondition } from "../index/service-filter.ts";
import { type AskedState, askedState, excludesState, stateCondition } from "./asked-state.ts";
import { maskQuoted } from "./quoted-text.ts";

/**
 * "How many X are in the index?" is a `SELECT COUNT(*)`, not something to ask a model.
 *
 * F23 — asked how many PRs the index held, `ask` answered "3", then "2.2 PRs: Wingetbot PR Triage
 * (queued) and Wingetbot PR Triage (pending)", then nothing. Ground truth was 173.
 *
 * Two things beyond the wrong number. `2.2` is proof the model was not counting anything — no
 * arithmetic over any set yields 2.2, it is a plausible-looking token. And the two items it named
 * as PRs were `github_actions` workflow runs, F12b's swamping delivering non-PR rows into the
 * context of a question explicitly about PRs.
 *
 * The root shape is F1's and F14's: the model answers about the CONTEXT while the user asked about
 * the INDEX, and nothing distinguishes them. A count is the worst case of that family — a
 * truncated list at least looks partial, while a bare number carries no signal that it came from
 * three items out of 173, and people trust numbers more than lists.
 *
 * So the number is computed here and appended deterministically, by the same path that carries the
 * other disclosures. The model may still phrase it badly; it can no longer be the source of it.
 */

/**
 * Question words that ask for a cardinality. Narrow on purpose: "how many" and "count" are
 * unambiguous, while "what are my PRs" is an enumeration (F14's territory, which discloses
 * truncation rather than counting).
 */
const COUNT_QUESTION = /\b(how many|number of|count of|total number)\b/i;

/**
 * Plural nouns a user reaches for, mapped to the `item.type` they mean.
 *
 * Deliberately small and exact. A fuzzy mapping is worse than none here: answering "how many
 * builds" with the `ci_run` count would be a confident answer to a question that was not asked,
 * and this whole finding is about confident answers to adjacent questions.
 */
const TYPE_WORDS: ReadonlyArray<readonly [RegExp, string]> = [
  [/\b(prs?|pull requests?|merge requests?)\b/i, "pr"],
  // In capitals only: "Mr" and "Mrs" are people.
  [/\bMRs?\b/, "pr"],
  [/\bissues?\b/i, "issue"],
  [/\bcommits?\b/i, "commit"],
  [/\bdeployments?\b/i, "deployment"],
  [/\bincidents?\b/i, "incident"],
  [/\breviews?\b/i, "review"],
];

/**
 * A word whose items are stored under more than one `item.type`: a forge's commits are `commit`,
 * a local repository's are `git_commit` (`connectors/git-commit-meta.ts`). Counting one of them
 * answered "0 commits" on an index that held 25.
 */
const TYPES_COUNTED: Readonly<Record<string, readonly string[]>> = {
  commit: ["commit", "git_commit"],
};

/**
 * A question about the size of the index itself: "how many items are indexed", "how many things
 * does the index hold". Both halves are needed. "How many items mention billing" names the same
 * noun and asks for something else, and "how many files are indexed" names a kind this module
 * cannot count.
 */
const EVERY_ITEM_NOUN = /\b(?:items?|things|entries|records)\b/i;
const ABOUT_THE_INDEX =
  /\b(?:indexed|in (?:the|my|this|your) index|(?:the|my|this|your) index (?:holds?|has|contains?))\b/i;

/** Whether a count question asks for the number of all indexed items. */
export function asksForEveryItem(input: string): boolean {
  return (
    countQuestionType(input) === null && EVERY_ITEM_NOUN.test(input) && ABOUT_THE_INDEX.test(input)
  );
}

/** What is left of "how many things are in Jira?" once the source is out: words that ask for no kind of item. */
const BARE_COUNT_WORDS: ReadonlySet<string> = new Set(
  "how many what is the total number count of all indexed items item things thing entries records are do does we i you have has there it hold nimbus exist now".split(
    " ",
  ),
);

/** Whether a question limited to sources asks for all their items. `rest`: the question without the limit. */
function asksForEveryItemThere(rest: string): boolean {
  if (!EVERY_ITEM_NOUN.test(rest)) return false;
  return (rest.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []).every((w) => BARE_COUNT_WORDS.has(w));
}

/** Of issues and pull requests, the kinds a question names; both when it names neither. */
export function namedListTypes(question: string): readonly string[] {
  const text = maskQuoted(question);
  const listed = TYPE_WORDS.filter(([, type]) => type === "issue" || type === "pr");
  const named = listed.filter(([re]) => re.test(text)).map(([, type]) => type);
  return named.length === 0 ? ["issue", "pr"] : [...new Set(named)];
}

export interface IndexCount {
  /** The `item.type` counted, or `null` for every indexed item. */
  readonly itemType: string | null;
  readonly total: number;
  /**
   * With `itemType: null` only: the question asked for the size of the index, so the total IS its
   * answer. Absent, the total is given because the question named no kind this module can count.
   */
  readonly everyItemAsked?: true;
  /** The sources the question named, when it named some: only their items were counted. */
  readonly sources?: readonly string[];
  /** The state the question asked for: only items known to be in it were counted. */
  readonly state?: AskedState;
}

/** The `item.type` a count question is about, or `undefined` when it is not a count question. */
export function countQuestionType(input: string): string | null | undefined {
  if (!COUNT_QUESTION.test(input)) return undefined;
  for (const [re, type] of TYPE_WORDS) {
    if (re.test(input)) return type;
  }
  // A count question naming no type we index — "how many people", "how many services". `null`
  // means "all items", which is a real, answerable number; the caller decides whether that is
  // what was asked. Returning a guess instead would be the failure this module exists to remove.
  return null;
}

/** `undefined` when the question is not a count question, so the caller appends nothing. */
export function indexCountFor(
  db: Database,
  input: string,
  scope?: {
    readonly services: readonly string[];
    readonly labels: readonly string[];
    readonly rest: string;
  },
): IndexCount | undefined {
  const itemType = countQuestionType(input);
  if (itemType === undefined) return undefined;
  // A state belongs to issues and pull requests; for "how many merged commits" the word says nothing here.
  const mayHaveState =
    itemType === "pr" || itemType === "issue" || (itemType === null && scope !== undefined);
  // "How many are not closed?": the number of the closed ones, or of all, would read as the answer.
  if (mayHaveState && excludesState(input)) return undefined;
  const state = mayHaveState ? askedState(input) : undefined;
  const every =
    scope === undefined
      ? asksForEveryItem(input)
      : itemType === null && asksForEveryItemThere(scope.rest);
  const kinds = state === undefined ? [] : ["issue", "pr"];
  const types = itemType === null ? kinds : (TYPES_COUNTED[itemType] ?? [itemType]);
  const total = countItems(db, types, scope?.services, state);
  if (total === undefined) return undefined;
  return {
    itemType,
    total,
    ...(scope === undefined ? {} : { sources: scope.labels }),
    ...(state === undefined ? {} : { state }),
    ...(every ? { everyItemAsked: true as const } : {}),
  };
}

/** The items of `types` (empty: of every type) within the sources and the state; `undefined`: unreadable. */
function countItems(
  db: Database,
  types: readonly string[],
  services: readonly string[] | undefined,
  state: AskedState | undefined,
): number | undefined {
  const conditions = [
    types.length === 0
      ? undefined
      : { sql: `type IN (${types.map(() => "?").join(", ")})`, params: types },
    serviceCondition(services, "service"),
    state === undefined ? undefined : stateCondition(state),
  ].filter((c) => c !== undefined);
  const where =
    conditions.length === 0 ? "" : ` WHERE ${conditions.map((c) => c.sql).join(" AND ")}`;
  try {
    const row = db
      .query(`SELECT COUNT(*) AS n FROM item${where}`)
      .get(...conditions.flatMap((c) => [...c.params])) as { n: number } | null;
    return row?.n ?? 0;
  } catch {
    // A count that cannot be read is not a count that is zero. Saying nothing leaves the model's
    // answer unqualified, which is where this started — but asserting 0 would be worse: it is a
    // specific claim, and a wrong specific claim is what F23 IS.
    return undefined;
  }
}

/** The line for a count that a source or a state narrowed: it names both, so the number cannot read as the whole. */
function limitedCountLine(count: IndexCount): string {
  const plural = count.total === 1 ? "" : "s";
  const every = count.state === undefined ? "of every type" : "(issues and pull requests)";
  const kind =
    count.itemType === null
      ? `item${plural} ${every}`
      : `\`${(TYPES_COUNTED[count.itemType] ?? [count.itemType]).join("` or `")}\` item${plural}`;
  const from = count.sources === undefined ? "" : ` from ${count.sources.join(" or ")}`;
  const state = count.state === undefined ? "" : ` known to be ${count.state}`;
  if (count.itemType === null && count.state === undefined && count.everyItemAsked !== true) {
    return (
      `_Counted from the index: **${String(count.total)}** indexed ${kind}${from}. Nimbus could not ` +
      "tell which kind of item this question is about, so this is not a count of what was asked — " +
      "and any count in the text above it was written from a handful of retrieved items._"
    );
  }
  return (
    `_Counted from the index: **${String(count.total)}** indexed ${kind}${from}${state}. ` +
    "This number is a direct query, not the model's estimate — any count in the text above it " +
    "was written from a handful of retrieved items._"
  );
}

/**
 * The authoritative line, appended to the reply after the model has run.
 *
 * States the exact number and where it came from, so a reader can tell it apart from the prose
 * above it — which may still say something else.
 */
export function indexCountLine(count: IndexCount): string {
  const plural = count.total === 1 ? "" : "s";
  if (count.sources !== undefined || count.state !== undefined) return limitedCountLine(count);
  if (count.itemType === null && count.everyItemAsked === true) {
    // "How many items are indexed?": the size of the whole index is exactly what was asked.
    return (
      `_Counted from the index: **${String(count.total)}** indexed item${plural} of every type, ` +
      "the size of the whole index. This number is a direct query, not the model's estimate — " +
      "any count in the text above it was written from a handful of retrieved items._"
    );
  }
  if (count.itemType === null) {
    // The question named nothing this module can count ("how many files", "how many people"). The
    // size of the whole index is a true number and not the answer: say both, or it reads as one.
    return (
      `_Counted from the index: **${String(count.total)}** indexed item${plural} of every type, ` +
      "the size of the whole index. Nimbus could not tell which kind of item this question is " +
      "about, so this is not a count of what was asked — and any count in the text above it was " +
      "written from a handful of retrieved items._"
    );
  }
  // A word counted over several storage types is named by the word, with the types after it:
  // "3 indexed `commit` items" named one type for a total that only one of the three rows has.
  const stored = TYPES_COUNTED[count.itemType];
  const storedNames = stored?.map((t) => `\`${t}\``).join(" or ");
  const what =
    storedNames === undefined
      ? `indexed \`${count.itemType}\` item${plural}`
      : `indexed ${count.itemType}${plural} (items of type ${storedNames})`;
  return (
    `_Counted from the index: **${String(count.total)}** ${what}. ` +
    "This number is a direct query, not the model's estimate — any count in the text above it " +
    "was written from a handful of retrieved items._"
  );
}
