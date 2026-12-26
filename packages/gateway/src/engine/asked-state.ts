/**
 * "What is open", "what was merged": the state a question asks about, and which stored items are in it.
 *
 * Pull requests and GitHub or GitLab issues store `state`; tickets store `status_category`, whose `unknown` is never
 * open and never closed (`connectors/ticket-depth.ts`). An item with neither is in no state.
 */
export type AskedState = "open" | "closed" | "merged";

const STATE_WORD = /(?<![\w/.-])(open|closed|merged)(?![\w/-]|\.\w)/gi;

/** The one state a question names. None, or two ("open or closed"), is no question about a state. */
export function askedState(question: string): AskedState | undefined {
  const named = new Set([...question.matchAll(STATE_WORD)].map((m) => m[0].toLowerCase()));
  return named.size === 1 ? ([...named][0] as AskedState) : undefined;
}

export function withoutStateWords(question: string): string {
  return question.replaceAll(STATE_WORD, " ");
}

const TICKET_CATEGORIES: Readonly<Record<AskedState, readonly string[]>> = {
  open: ["todo", "in_progress"],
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
  if (typeof stored === "string") return stored === state;
  // lane-census: scope=issue service=jira,linear
  const category = metadata?.["status_category"];
  if (typeof category !== "string" || category === "unknown") return undefined;
  return TICKET_CATEGORIES[state].includes(category);
}

/** The same rule for a query over `item`. A damaged row (`metadata` is not JSON) is in no state. */
export function stateCondition(state: AskedState): {
  readonly sql: string;
  readonly params: readonly string[];
} {
  const read = (path: string): string =>
    `CASE WHEN json_valid(metadata) THEN json_extract(metadata, '${path}') END`;
  const categories = TICKET_CATEGORIES[state];
  if (categories.length === 0) return { sql: `${read("$.state")} = ?`, params: [state] };
  return {
    sql: `(${read("$.state")} = ? OR (${read("$.state")} IS NULL AND ${read("$.status_category")} IN (${categories.map(() => "?").join(", ")})))`,
    params: [state, ...categories],
  };
}
