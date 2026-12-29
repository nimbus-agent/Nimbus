import { maskQuoted } from "./quoted-text.ts";

/**
 * "What is open", "what was merged": the state a question asks about, and which stored items are in it.
 *
 * Pull requests and GitHub or GitLab issues store `state`; tickets store `status_category`, whose `unknown` is never
 * open and never closed (`connectors/ticket-depth.ts`). An item with neither is in no state. "In progress" is the part of
 * the open tickets that somebody works on; an open pull request or issue does not say whether it is.
 */
export type AskedState = "open" | "in progress" | "closed" | "merged";

const STATE_WORD = /(?<![\w/.-])(open|in[\s-]+progress|closed|merged)(?![\w/-]|\.\w)/gi;
/** "In progress reports" are reports. */
const REPORT_AFTER = /^\s+(?:bar|note|report|update)s?\b/i;

/** What turns a state round, with at most two words between: "not yet merged", "except the closed". */
const NEGATED =
  /(?:\b(?:not|never|no longer|without|except|excluding|exclude|besides|other than|ignore|ignoring)|n't)\s+(?:[\w']+\s+){0,2}$/i;

function stateWords(question: string): RegExpExecArray[] {
  return [...maskQuoted(question).matchAll(STATE_WORD)].filter(
    (m) => !(/progress$/i.test(m[0]) && REPORT_AFTER.test(m.input.slice(m.index + m[0].length))),
  );
}

/** Whether the question leaves a state out ("which are not closed?"): no list or count here answers that. */
export function excludesState(question: string): boolean {
  return stateWords(question).some((m) =>
    NEGATED.test(m.input.slice(Math.max(0, m.index - 80), m.index)),
  );
}

/**
 * The one state a question names. None, two ("open or closed") or a negated one is no question about a state; "open or
 * in progress" is one, because what is in progress is open.
 */
export function askedState(question: string): AskedState | undefined {
  const named = new Set(stateWords(question).map((m) => m[0].toLowerCase().replace(/[\s-]+/, " ")));
  if (named.has("open")) named.delete("in progress");
  if (named.size !== 1 || excludesState(question)) return undefined;
  return [...named][0] as AskedState;
}

/** The question without its state words; one inside quotes is search text and stays. */
export function withoutStateWords(question: string): string {
  let rest = question;
  for (const m of stateWords(question).toReversed()) {
    rest = `${rest.slice(0, m.index)} ${rest.slice(m.index + m[0].length)}`;
  }
  return rest;
}

const TICKET_CATEGORIES: Readonly<Record<AskedState, readonly string[]>> = {
  open: ["todo", "in_progress"],
  "in progress": ["in_progress"],
  closed: ["done", "canceled"],
  merged: [],
};

/** Whether stored metadata says the item is in `state`; undefined when it says nothing about a state. */
export function isInState(
  metadata: Readonly<Record<string, unknown>> | undefined,
  state: AskedState,
): boolean | undefined {
  // lane-census: scope=pr
  const stored = metadata?.["state"];
  if (typeof stored === "string") {
    return state === "in progress" && stored === "open" ? undefined : stored === state;
  }
  // lane-census: scope=issue service=jira,linear
  const category = metadata?.["status_category"];
  if (typeof category !== "string" || category === "unknown") return undefined;
  return TICKET_CATEGORIES[state].includes(category);
}

/** The same rule for a query over `item`: NULL where nothing says a state. A damaged row (`metadata` is not JSON) is in no state. */
export function stateCondition(state: AskedState): {
  readonly sql: string;
  readonly params: readonly string[];
} {
  const read = (path: string): string =>
    `CASE WHEN json_valid(metadata) THEN json_extract(metadata, '${path}') END`;
  const stored = read("$.state");
  const category = `NULLIF(${read("$.status_category")}, 'unknown')`;
  const categories = TICKET_CATEGORIES[state];
  return {
    sql: `(CASE WHEN ${stored} IS NOT NULL THEN NULLIF(${stored}, ?) = ? WHEN ${category} IS NOT NULL THEN ${category} IN (${categories.map(() => "?").join(", ")}) END)`,
    // Open says nothing about being in progress: it reads as NULL there. No row is in the empty state.
    params: [state === "in progress" ? "open" : "", state, ...categories],
  };
}
