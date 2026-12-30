import type { Database } from "bun:sqlite";
import { trackerFor } from "../../trackers/registry.ts";
import { parseJsonObject } from "../../util/json-object.ts";
import { cleanContextText } from "../item-state.ts";
import { clipContextText, type LocalContextItem } from "./context-item.ts";

/**
 * Who a ticket is assigned to, by name. The names are in `person`, the ids in the ticket's `assignee_ids`. They stay
 * on this computer: every caller asks `mayNamePeople` first.
 */

const NAME_MAX_CHARS = 80;
const UNNAMED = "assigned, but Nimbus does not know the name";

/** Whether the names of a tracker's assignees are stored. */
export const namesAssignees = (service: string): boolean =>
  (trackerFor(service)?.assigneeAccount ?? null) !== null;

type PersonRow = { readonly id: string; readonly name: string | null; readonly account: string };

/** A person's name as it goes into the context: no address, and never the account's own id. */
function shownName(row: PersonRow): string | undefined {
  if (row.name === null || row.name === row.account) return undefined;
  const name = cleanContextText(row.name)
    .split(" ")
    .filter((word) => !word.includes("@"))
    .join(" ");
  return name === "" ? undefined : clipContextText(name, NAME_MAX_CHARS);
}

/** The people with an account at the tracker, or those with one of the accounts `ids`. */
function people(db: Database, service: string, ids?: readonly string[]): PersonRow[] {
  const column = trackerFor(service)?.assigneeAccount ?? null;
  if (column === null) return [];
  const which = ids === undefined ? "IS NOT NULL" : `IN (${ids.map(() => "?").join(", ")})`;
  return db
    .query(
      `SELECT id, display_name AS name, ${column} AS account FROM person WHERE ${column} ${which} ORDER BY id`,
    )
    .all(...(ids ?? [])) as PersonRow[];
}

const strings = (value: unknown): string[] | undefined =>
  Array.isArray(value) ? value.filter((v) => typeof v === "string") : undefined;

/** `nobody`, the names, or undefined when the index does not know. */
function assigneeOf(db: Database, service: string, metadata: string | null): string | undefined {
  const ids = strings(parseJsonObject(metadata)?.["assignee_ids"]);
  if (ids === undefined) return undefined;
  if (ids.length === 0) return "nobody";
  const names = people(db, service, ids)
    .map(shownName)
    .filter((name) => name !== undefined);
  return names.length === 0 ? UNNAMED : names.join(", ");
}

type Item = Omit<LocalContextItem, "rank">;

/** The items with who has them, from the CURRENT rows: not for a point-in-time turn, and only where people may be named. */
export function withAssignees<T extends Item>(db: Database, items: readonly T[]): T[] {
  const row = db.query("SELECT service, metadata FROM item WHERE id = ? AND type = 'issue'");
  return items.map((item) => {
    const stored = row.get(item.sourceId) as { service: string; metadata: string | null } | null;
    const assignee = stored === null ? undefined : assigneeOf(db, stored.service, stored.metadata);
    return assignee === undefined ? item : { ...item, assignee };
  });
}

/** One person, with the account they have at each of the trackers asked about. */
export type Assignee = {
  readonly personId: string;
  readonly name: string;
  readonly accounts: ReadonlyMap<string, string>;
};

const wordsOf = (text: string): string[] =>
  text
    .normalize("NFC")
    .toLowerCase()
    .match(/[\p{L}\p{M}\p{N}]+/gu) ?? [];

/**
 * The people a typed name fits, by whole words of their name: "Al" is not in "Sally". A name typed in full is that
 * person alone, though it is part of another's.
 */
export function peopleCalled(db: Database, name: string, services: readonly string[]): Assignee[] {
  const asked = wordsOf(name);
  if (asked.length === 0) return [];
  const found = new Map<string, Assignee & { readonly accounts: Map<string, string> }>();
  for (const service of services) {
    for (const row of people(db, service)) {
      const shown = shownName(row);
      const words = new Set(wordsOf(shown ?? ""));
      if (shown === undefined || !asked.every((word) => words.has(word))) continue;
      const person = found.get(row.id) ?? { personId: row.id, name: shown, accounts: new Map() };
      person.accounts.set(service, row.account);
      found.set(row.id, person);
    }
  }
  const all = [...found.values()];
  const exact = all.filter((p) => wordsOf(p.name).join(" ") === asked.join(" "));
  return exact.length === 1 ? exact : all;
}
