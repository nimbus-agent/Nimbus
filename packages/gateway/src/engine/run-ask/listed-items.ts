import type { Database } from "bun:sqlite";
import { escapeLikeLiteral } from "../../index/item-store.ts";
import { serviceCondition } from "../../index/service-filter.ts";
import type { ContributingPass } from "../ask-explain-types.ts";
import { type AskedState, stateCondition } from "../asked-state.ts";
import { formatStoredItem, type LocalContextItem } from "./context-item.ts";

/** Issues and pull requests read as a LIST (by repository, by state), where a word search finds the wrong ones. */

const FORGES = ["github", "gitlab", "bitbucket"] as const;

/** What an address puts after the repository: GitLab's `-`, or the name of a tab. */
const AFTER_REPOSITORY: ReadonlySet<string> = new Set([
  "-",
  "issues",
  "pull",
  "pulls",
  "pull-requests",
  "merge_requests",
  "commit",
  "commits",
  "tree",
  "blob",
  "actions",
  "src",
]);

function repositoryOfAddress(address: string): string | undefined {
  let path = address.split(/[?#"'`<>)]/, 1)[0] ?? "";
  while (/[.,;:!]$/.test(path)) path = path.slice(0, -1);
  const parts = path
    .split("/")
    .slice(3)
    .filter((p) => p !== "");
  const end = parts.findIndex((p, i) => i >= 2 && AFTER_REPOSITORY.has(p.toLowerCase()));
  const slug = (end === -1 ? parts : parts.slice(0, end)).join("/");
  return /^[\w.-]+(?:\/[\w.-]+)+$/.test(slug) ? slug.toLowerCase() : undefined;
}

/** The repositories a question may name, lower case: `owner/name`, a nested GitLab path, or an address. */
export function repositorySlugs(question: string): string[] {
  const out = new Set<string>();
  const words = question.replaceAll(/https?:\/\/\S+/gi, (address) => {
    const slug = repositoryOfAddress(address);
    if (slug !== undefined) out.add(slug);
    return " ";
  });
  for (const m of words.matchAll(/\b([A-Za-z0-9_.-]+(?:\/[A-Za-z0-9_.-]+)+)\b/g)) {
    out.add((m[1] ?? "").toLowerCase());
  }
  return [...out];
}

type Row = {
  id: string;
  service: string;
  type: string;
  title: string;
  body_preview: string | null;
  url: string | null;
  metadata: string | null;
};

type Condition = { readonly sql: string; readonly params: readonly string[] };

function select(
  db: Database,
  conditions: readonly (Condition | undefined)[],
  limit: number,
): Array<Omit<LocalContextItem, "rank">> {
  const given = conditions.filter((c) => c !== undefined);
  const rows = db
    .query(
      `SELECT id, service, type, title, body_preview, url, metadata
       FROM item
       WHERE type IN ('issue', 'pr') AND ${given.map((c) => c.sql).join(" AND ")}
       ORDER BY modified_at DESC, synced_at DESC, title ASC
       LIMIT ?`,
    )
    .all(...given.flatMap((c) => [...c.params]), limit) as Row[];
  return rows.map((row) => formatStoredItem(row));
}

/** The newest issues and pull requests of one repository, on any forge (or those in `services`). */
export function itemsOfRepository(
  db: Database,
  slug: string,
  by: {
    readonly services?: readonly string[] | undefined;
    readonly state?: AskedState | undefined;
  },
  limit: number,
): Array<Omit<LocalContextItem, "rank">> {
  const forges = FORGES.filter((f) => by.services?.includes(f) ?? true);
  // `_` (legal in a slug) and `%` are LIKE wildcards: escape them, and say so with ESCAPE.
  const name = escapeLikeLiteral(slug);
  return select(
    db,
    [
      serviceCondition(forges, "service"),
      {
        // The address too, with any host: a gateway serves one GitHub, github.com or an Enterprise Server.
        sql: String.raw`(lower(external_id) LIKE ? ESCAPE '\' OR lower(external_id) LIKE ? ESCAPE '\' OR lower(url) LIKE ? ESCAPE '\')`,
        params: [`${name}#%`, `${name}!%`, `%/${name}/%`],
      },
      by.state === undefined ? undefined : stateCondition(by.state),
    ],
    limit,
  );
}

/** The newest issues and pull requests of these sources in one state. */
function itemsInState(
  db: Database,
  services: readonly string[],
  state: AskedState,
  limit: number,
): Array<Omit<LocalContextItem, "rank">> {
  return select(db, [serviceCondition(services, "service"), stateCondition(state)], limit);
}

export type Listing = {
  readonly pass: Extract<ContributingPass, { kind: "listed" }>;
  readonly items: Array<Omit<LocalContextItem, "rank">>;
};

/**
 * "What is open in acme/shop on GitLab?" asks for a list, not for the word "open". Nothing when the question names no
 * state, or neither an indexed repository nor a source: "what is open?" over every source is no list anyone can use.
 */
export function listByState(
  db: Database,
  slugs: readonly string[],
  services: readonly string[] | undefined,
  state: AskedState | undefined,
  limit: number,
): Listing[] {
  if (state === undefined) return [];
  // A slug no row has is a file path or a date.
  const known = slugs.filter((slug) => itemsOfRepository(db, slug, { services }, 1).length > 0);
  if (known.length > 0) {
    return known.flatMap((slug) => {
      const items = itemsOfRepository(db, slug, { services, state }, limit);
      return items.length === 0 ? [] : [{ pass: { kind: "listed", slug, state }, items }];
    });
  }
  const items = services === undefined ? [] : itemsInState(db, services, state, limit);
  return items.length === 0 ? [] : [{ pass: { kind: "listed", state }, items }];
}
