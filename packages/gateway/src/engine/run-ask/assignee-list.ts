import type { Database } from "bun:sqlite";
import type { LocalIndex } from "../../index/local-index.ts";
import { serviceCondition } from "../../index/service-filter.ts";
import { listWorkSnapshot } from "../../index/work-snapshot-store.ts";
import { joinWords, STATUS_CATEGORY_TRACKERS } from "../../trackers/registry.ts";
import { type AskedAssigneeList, askedAssigneeList } from "../asked-assignee.ts";
import { stateCondition } from "../asked-state.ts";
import { type Assignee, namesAssignees, peopleCalled, withAssignees } from "./assignees.ts";
import { formatStoredItem, type LocalContextItem } from "./context-item.ts";
import { LOCAL_CONTEXT_TOTAL_PROBE_LIMIT } from "./context-selection.ts";
import { type ListAnswer, listContext } from "./list-context.ts";
import { namedItems } from "./named-items.ts";
import type { SourceScope } from "./source-scope.ts";

/**
 * "Which open Jira tickets are assigned to Dana?" as a list the index is asked for, not a word search: a ticket's text
 * need not name who has it. Only for a turn where people may be named (`mayNamePeople`).
 */

type Condition = { readonly sql: string; readonly params: readonly (string | number)[] };
type Row = Parameters<typeof formatStoredItem>[0];

const IDS = "CASE WHEN json_valid(metadata) THEN metadata ELSE '{}' END, '$.assignee_ids'";
const KNOWN = `json_type(${IDS}) IS 'array'`;
const HAS_ID = `EXISTS (SELECT 1 FROM json_each(${IDS}) WHERE value = ?)`;

const NEVER: Condition = { sql: "0", params: [] };
const anyOf = (conditions: readonly Condition[]): Condition =>
  conditions.length === 0
    ? NEVER
    : {
        sql: `(${conditions.map((c) => c.sql).join(" OR ")})`,
        params: conditions.flatMap((c) => [...c.params]),
      };

const accountsCondition = (accounts: ReadonlyMap<string, string>): Condition =>
  anyOf(
    [...accounts].map(([service, id]) => ({
      sql: `(service = ? AND ${HAS_ID})`,
      params: [service, id],
    })),
  );

/** The owner's own id at a tracker: the one that all the tickets of its last answer to "assigned to me" share most. */
function ownAccount(db: Database, service: string): string | undefined {
  const rows = db
    .query(
      `SELECT a.value AS id, COUNT(*) AS n
         FROM work_snapshot w JOIN item i ON i.id = w.item_id,
              json_each(CASE WHEN json_valid(i.metadata) THEN i.metadata ELSE '{}' END, '$.assignee_ids') a
        WHERE w.service = ? AND w.relation = 'assigned'
        GROUP BY a.value ORDER BY n DESC LIMIT 2`,
    )
    .all(service) as { id: string; n: number }[];
  const [first, second] = rows;
  return first === undefined || first.n === second?.n ? undefined : first.id;
}

/** The owner's tickets: by their id, and those the tracker named as theirs and whose row does not say who has them. */
function ownCondition(db: Database, services: readonly string[]): Condition {
  const accounts = new Map<string, string>();
  const named: Condition[] = [];
  for (const service of services) {
    const id = ownAccount(db, service);
    if (id !== undefined) accounts.set(service, id);
    const ids = listWorkSnapshot(db, service, "assigned").map((m) => m.itemId);
    const unsure = id === undefined ? "" : ` AND NOT (${KNOWN})`;
    named.push({
      sql: `(id IN (SELECT value FROM json_each(?))${unsure})`,
      params: [JSON.stringify(ids)],
    });
  }
  return anyOf([...(accounts.size === 0 ? [] : [accountsCondition(accounts)]), ...named]);
}

function read(db: Database, asked: AskedAssigneeList, theirs: Condition) {
  const state = asked.state === undefined ? undefined : stateCondition(asked.state);
  const parts: Condition[] = [
    { sql: "type = 'issue'", params: [] },
    serviceCondition(asked.services, "service") ?? NEVER,
    ...(state === undefined ? [] : [state]),
  ];
  const where = parts.map((c) => c.sql).join(" AND ");
  const params = parts.flatMap((c) => [...c.params]);
  const counts = db
    .query(
      `SELECT COUNT(*) FILTER (WHERE mine) AS total, COUNT(*) FILTER (WHERE NOT mine AND NOT known) AS unknown
         FROM (SELECT ${theirs.sql} AS mine, ${KNOWN} AS known FROM item WHERE ${where})`,
    )
    .get(...theirs.params, ...params) as { total: number; unknown: number };
  const rows = db
    .query(
      `SELECT id, service, type, title, body_preview, url, metadata
         FROM item WHERE ${where} AND ${theirs.sql}
        ORDER BY modified_at DESC, id ASC LIMIT ?`,
    )
    .all(...params, ...theirs.params, LOCAL_CONTEXT_TOTAL_PROBE_LIMIT) as Row[];
  return { ...counts, items: rows.map((row) => formatStoredItem(row)) };
}

const tickets = (n: number, before: string): string =>
  `${String(n)} ${before}ticket${n === 1 ? "" : "s"}`;

function lineOf(asked: AskedAssigneeList, whose: string, total: number, unknown: number): string {
  const source = joinWords(asked.labels, "and");
  const state = asked.state === undefined ? "" : `${asked.state} `;
  const counted = tickets(total, `indexed ${state}${source} `);
  const said = `${counted} ${total === 1 ? "is" : "are"} ${whose}, as of the last sync.`;
  if (unknown === 0) return `_${said}_`;
  const them = unknown === 1 ? "it" : "them";
  const more = tickets(unknown, "more ");
  return `_${said} For ${more} the index does not say who has ${them}; \`nimbus index rebody\` can add that._`;
}

const NAMES_SHOWN = 5;

/** Why nobody was picked: no person of that name, or several. */
function unclearLine(name: string, found: readonly Assignee[], labels: readonly string[]): string {
  const source = joinWords(labels, "or");
  if (found.length === 0) {
    return `_Nimbus knows nobody called "${name}" in ${source}, so it listed no tickets._`;
  }
  const names = found.slice(0, NAMES_SHOWN).map((p) => p.name);
  const more = found.length > NAMES_SHOWN ? ` and ${String(found.length - NAMES_SHOWN)} more` : "";
  return `_"${name}" fits ${String(found.length)} people in ${source}: ${names.join(", ")}${more}. Nimbus listed no tickets; ask again with the full name._`;
}

const nothing = (line: string): ListAnswer => ({ context: undefined, line });

type Whose = { readonly condition: Condition; readonly words: string } | ListAnswer;

function whoseTickets(db: Database, asked: AskedAssigneeList): Whose {
  const { assignee, services, labels } = asked;
  switch (assignee.who) {
    case "me":
      return { condition: ownCondition(db, services), words: "assigned to you" };
    case "nobody":
      return {
        condition: { sql: `(${KNOWN} AND json_array_length(${IDS}) = 0)`, params: [] },
        words: "assigned to nobody",
      };
    case "several":
      return nothing("_Nimbus can list the tickets of one person at a time, so it listed none._");
    case "person": {
      const unnamed = services.findIndex((s) => !namesAssignees(s));
      if (unnamed !== -1) {
        return nothing(
          `_Nimbus does not store the names of ${labels[unnamed] ?? "this source"} assignees, so it listed no tickets._`,
        );
      }
      const found = peopleCalled(db, assignee.name, services);
      const [person] = found;
      if (person === undefined || found.length > 1) {
        return nothing(unclearLine(assignee.name, found, labels));
      }
      return { condition: accountsCondition(person.accounts), words: `assigned to ${person.name}` };
    }
  }
}

/** The list a question asks for by its assignee, before the index is asked; undefined when it asks for none. */
export function askedTicketsOf(
  localIndex: LocalIndex,
  question: string,
  scope?: Pick<SourceScope, "services" | "strict">,
): AskedAssigneeList | undefined {
  const asked = askedAssigneeList(question);
  if (asked === undefined) return undefined;
  // "Use only Jira: which Linear tickets ...": the limit holds, so this list cannot be given.
  if (scope?.strict === true && !asked.services.every((s) => scope.services.includes(s))) {
    return undefined;
  }
  const trackers = new Set<string>(STATUS_CATEGORY_TRACKERS.map((t) => t.service));
  if (!asked.services.every((s) => trackers.has(s))) return undefined;
  const db = localIndex.getDatabase();
  const holds = db.query("SELECT 1 FROM item WHERE service = ? AND type = 'issue' LIMIT 1");
  if (asked.services.every((s) => holds.get(s) === null)) return undefined;
  // "Is SHOP-20 assigned to Dana?" is about one ticket.
  return namedItems(db, question, undefined).length > 0 ? undefined : asked;
}

export function assigneeAnswer(
  localIndex: LocalIndex,
  asked: AskedAssigneeList,
  clock: { readonly nowMs: number; readonly zone: string },
): ListAnswer {
  const db = localIndex.getDatabase();
  const whose = whoseTickets(db, asked);
  if ("line" in whose) return whose;
  const { items, total, unknown } = read(db, asked, whose.condition);
  const line = lineOf(asked, whose.words, total, unknown);
  if (items.length === 0) return nothing(line);
  const state = asked.state === undefined ? "" : `${asked.state} `;
  // A ticket in progress is open too; without this a model leaves it out.
  const open = asked.state === "open" ? "; all of them count as open, those in progress too" : "";
  const title = `${state}tickets ${whose.words}, last changed first${open}`;
  const named = (shown: readonly Omit<LocalContextItem, "rank">[]) => withAssignees(db, shown);
  return { line, context: listContext(db, { title, items, total }, clock, named) };
}
