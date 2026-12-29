import type { Database } from "bun:sqlite";
import { plainHyphens } from "../answer-guard/status-line.ts";
import { formatStoredItem, type LocalContextItem } from "./context-item.ts";

/**
 * The items a question names by their id at the source: `SHOP-20`, `acme/shop#91`, `group/app!7`. The word search
 * reads titles and texts only, and a ticket's key is in neither: without this, a question about SHOP-20 got the items
 * that mention it and not the ticket.
 */

const MAX_NAMES = 8;

/** The trackers whose items are stored under the key people write. */
const TRACKERS = ["jira", "linear"] as const;

/** Also at the end of an address (`/browse/SHOP-20`). */
const TRACKER_KEY = /(?<![\w-])([a-z][a-z0-9_]*-\d+)(?![\w-])/gi;
const FORGE_ITEM = /(?<![\w/.-])([\w.-]+(?:\/[\w.-]+)+)([#!])(\d+)(?!\w)/g;

export type NamedItem = {
  readonly name: string;
  readonly item: Omit<LocalContextItem, "rank">;
};

/** Each stored id a name in the question can stand for, with the name. */
function idsNamed(asked: string): Map<string, string> {
  const question = plainHyphens(asked);
  const ids = new Map<string, string>();
  const names = new Set<string>();
  const add = (name: string, stored: readonly string[]): void => {
    if (!names.has(name) && names.size >= MAX_NAMES) return;
    names.add(name);
    for (const id of stored) ids.set(id, name);
  };
  for (const m of question.matchAll(TRACKER_KEY)) {
    const key = (m[1] ?? "").toUpperCase();
    add(
      key,
      TRACKERS.map((service) => `${service}:${key}`),
    );
  }
  for (const [name, repo = "", sign = "", number = ""] of question.matchAll(FORGE_ITEM)) {
    add(
      name,
      sign === "#"
        ? ["github", "gitlab", "bitbucket"].flatMap((service) => [
            `${service}:${repo}#${number}`,
            `${service}:${repo}#issue-${number}`,
          ])
        : [`gitlab:${repo}!${number}`],
    );
  }
  return ids;
}

/** In the order the question names them; only from `services` when given. */
export function namedItems(
  db: Database,
  question: string,
  services: readonly string[] | undefined,
): NamedItem[] {
  const ids = idsNamed(question);
  if (ids.size === 0) return [];
  const rows = db
    .query(
      `SELECT id, service, type, title, body_preview, url, metadata
       FROM item
       WHERE id IN (${[...ids.keys()].map(() => "?").join(", ")})`,
    )
    .all(...ids.keys()) as Array<Parameters<typeof formatStoredItem>[0]>;
  const byId = new Map(rows.map((row) => [row.id, row]));
  return [...ids].flatMap(([id, name]) => {
    const row = byId.get(id);
    if (row === undefined || services?.includes(row.service) === false) return [];
    return [{ name, item: formatStoredItem(row) }];
  });
}
