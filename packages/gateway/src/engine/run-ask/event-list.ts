import type { Database } from "bun:sqlite";
import type { LocalIndex } from "../../index/local-index.ts";
import { serviceCondition } from "../../index/service-filter.ts";
import { givenContextItem } from "../answer-guard/given-items.ts";
import { type AskedEvent, askedEvent, type Clock } from "../asked-event.ts";
import { stateCondition } from "../asked-state.ts";
import { stripInternalRankField } from "../context-fairness.ts";
import { wrapToolOutput } from "../tool-output-envelope.ts";
import { buildCandidatePool, summarizeDiscardedTail } from "./candidate-pool.ts";
import { formatStoredItem, type LocalContextItem } from "./context-item.ts";
import { LOCAL_CONTEXT_TOTAL_PROBE_LIMIT } from "./context-selection.ts";
import { AHEAD_MS, contextTime, eventKey, nowNote, withTimes } from "./item-times.ts";
import { inRepository, itemsOfRepository, repositorySlugs } from "./listed-items.ts";
import {
  LIST_ONLY_NOTE,
  type LocalIndexedContext,
  NO_SEARCH,
  resolveLocalContextItemLimit,
} from "./local-context.ts";

/**
 * "Which pull requests were merged in the last week?" read from the stored time of that event. The other lists are
 * ordered by the last change, where an old pull request with a new comment pushes out one merged two days ago.
 */

/** "The newest" with no span: this many. */
const NEWEST_COUNT = 5;

type Row = Parameters<typeof formatStoredItem>[0];
type Condition = { readonly sql: string; readonly params: readonly (string | number)[] };

/** SQL for the time of the event, by the row's type; NULL where the row holds none. Every part is from a fixed table. */
function eventTimeSql(event: AskedEvent): string {
  const cases = event.types.flatMap((type) => {
    const key = eventKey(type, event.word);
    return key === undefined ? [] : [`WHEN '${type}' THEN json_extract(metadata, '$.${key}')`];
  });
  return `CASE WHEN json_valid(metadata) THEN CASE type ${cases.join(" ")} END END`;
}

/** The rows the question is about, whatever their time. */
function asked(
  event: AskedEvent,
  services: readonly string[] | undefined,
  slugs: readonly string[],
): Condition {
  // An open pull request has no time of merging and is not missing one.
  const state = event.word === "merged" ? "merged" : event.state;
  const parts: Array<Condition | undefined> = [
    { sql: `type IN (${event.types.map(() => "?").join(", ")})`, params: event.types },
    serviceCondition(services, "service"),
    state === undefined ? undefined : stateCondition(state),
    slugs.length === 0
      ? undefined
      : {
          sql: `(${slugs.map((slug) => inRepository(slug).sql).join(" OR ")})`,
          params: slugs.flatMap((slug) => [...inRepository(slug).params]),
        },
  ];
  const given = parts.filter((c) => c !== undefined);
  return {
    sql: given.map((c) => c.sql).join(" AND "),
    params: given.flatMap((c) => [...c.params]),
  };
}

/**
 * The rows that have the event behind them, so that one without its time is missing it. What is still open has no time
 * of resolution and misses none. PagerDuty stores a `status`; FireHydrant's incidents are over only with a time.
 */
function over(event: AskedEvent): Condition {
  if (event.word !== "resolved") return { sql: "1", params: [] };
  const closed = stateCondition("closed");
  const status = "CASE WHEN json_valid(metadata) THEN json_extract(metadata, '$.status') END";
  return {
    sql: `CASE WHEN type = 'issue' THEN ${closed.sql} ELSE ${status} = 'resolved' END`,
    params: closed.params,
  };
}

type Found = {
  readonly items: Array<Omit<LocalContextItem, "rank">>;
  /** How many are in the span. */
  readonly total: number;
  /** How many of the kind (and state) asked for had the event and hold no time of it. */
  readonly untimed: number;
};

function read(db: Database, event: AskedEvent, where: Condition, clock: Clock): Found {
  const time = eventTimeSql(event);
  const ended = over(event);
  // The bounds of `itemTimes`: a time outside them is none, and one a little ahead is a source with a faster clock.
  const latest = clock.nowMs + AHEAD_MS;
  const from = event.fromMs ?? 1;
  const to = event.toMs ?? latest + 1;
  const counts = db
    .query(
      `SELECT COUNT(*) FILTER (WHERE typeof(t) IN ('integer', 'real') AND t >= ? AND t < ?) AS total,
              COUNT(*) FILTER (WHERE ended AND (t IS NULL OR typeof(t) NOT IN ('integer', 'real')
                                                OR t <= 0 OR t > ?)) AS untimed
       FROM (SELECT ${time} AS t, ${ended.sql} AS ended FROM item WHERE ${where.sql})`,
    )
    .get(from, to, latest, ...ended.params, ...where.params) as { total: number; untimed: number };
  const rows = db
    .query(
      `SELECT * FROM (
         SELECT id, service, type, title, body_preview, url, metadata, ${time} AS t
         FROM item WHERE ${where.sql})
       WHERE typeof(t) IN ('integer', 'real') AND t >= ? AND t < ?
       ORDER BY t DESC, id ASC
       LIMIT ?`,
    )
    .all(
      ...where.params,
      from,
      to,
      event.fromMs === undefined ? NEWEST_COUNT : LOCAL_CONTEXT_TOTAL_PROBE_LIMIT,
    ) as Row[];
  return { items: rows.map((row) => formatStoredItem(row)), ...counts };
}

const DONE: Readonly<Record<AskedEvent["word"], string>> = {
  opened: "opening",
  merged: "merging",
  resolved: "resolution",
  started: "start",
};

/** "1 pull request", "2 pull requests": every noun here takes a plain "s". */
const counted = (n: number, before: string, noun: string): string =>
  `${String(n)} ${before}${n === 1 ? noun.slice(0, -1) : noun}`;

/** What Nimbus says of the list itself, under the answer. */
function lineOf(event: AskedEvent, found: Found, clock: Clock): string {
  const state = event.state === undefined ? "" : `${event.state} `;
  const from = event.fromMs === undefined ? undefined : contextTime(event.fromMs, clock.zone);
  const to = event.toMs === undefined ? undefined : contextTime(event.toMs, clock.zone);
  const until = to === undefined ? "" : ` and before ${to}`;
  const span =
    from === undefined
      ? `The newest ${state}${event.noun} by their time of ${DONE[event.word]}`
      : `${counted(found.total, `indexed ${state}`, event.noun)} ${event.word} since ${from}${until} (${clock.zone})`;
  const missing = counted(
    found.untimed,
    `${event.word === "merged" || event.word === "resolved" ? `${event.word} ` : ""}${state}`,
    event.noun,
  );
  const verbs = found.untimed === 1 ? ["holds", "is"] : ["hold", "are"];
  const untimed =
    found.untimed === 0
      ? ""
      : ` ${missing} ${verbs[0]} no time of ${DONE[event.word]} and ${verbs[1]} not counted here.`;
  return `_${span}.${untimed}_`;
}

export type EventAnswer = {
  /** Undefined when nothing is in the span. */
  readonly context: LocalIndexedContext | undefined;
  readonly line: string;
};

/** The answer to a question about the time of an event; undefined when it is none, or asks for more than that. */
export function eventAnswer(
  localIndex: LocalIndex,
  question: string,
  services: readonly string[] | undefined,
  clock: Clock,
): EventAnswer | undefined {
  const db = localIndex.getDatabase();
  const slugs = repositorySlugs(question).filter(
    (slug) => itemsOfRepository(db, slug, { services }, 1).length > 0,
  );
  const event = askedEvent(question, clock, slugs);
  if (event === undefined) return undefined;
  const found = read(db, event, asked(event, services, slugs), clock);
  // A kind that holds no such time at all (GitHub issues) must not read as "there is no newest one".
  if (event.fromMs === undefined && found.items.length === 0) return undefined;
  const line = lineOf(event, found, clock);
  if (found.items.length === 0) return { context: undefined, line };
  const limit = resolveLocalContextItemLimit();
  const shown = withTimes(db, found.items.slice(0, limit), clock).map((item, i) => ({
    ...item,
    rank: i + 1,
  }));
  const pool = buildCandidatePool({
    byId: new Map(found.items.map((item) => [item.sourceId, item])),
    passById: new Map(found.items.map((item) => [item.sourceId, { kind: "listed" }])),
    rankedById: new Map(),
    primary: [],
    shownIds: new Set(shown.map((item) => item.sourceId)),
    limit,
  });
  const total = event.fromMs === undefined ? shown.length : found.total;
  return {
    line,
    context: {
      text: `Indexed Nimbus context (${event.noun}, newest ${event.word} first):\n${nowNote(shown, clock)}${wrapToolOutput(
        { service: "nimbus", tool: "localIndex.searchRanked" },
        stripInternalRankField(shown),
      )}`,
      given: shown.map(givenContextItem),
      truncation: { shown: shown.length, total, atLeast: false },
      explain: {
        searchTerms: "",
        primaryRetrieval: { ...NO_SEARCH, notes: [LIST_ONLY_NOTE] },
        pool,
        discardedTail: summarizeDiscardedTail(pool),
      },
    },
  };
}
