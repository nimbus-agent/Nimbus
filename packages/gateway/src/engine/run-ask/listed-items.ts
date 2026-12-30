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

/** Names GitLab keeps for its own routes: no project or group can have one, while one may be called "issues". */
const GITLAB_RESERVED: ReadonlySet<string> = new Set([
  "-",
  "badges",
  "blame",
  "blob",
  "builds",
  "commits",
  "files",
  "raw",
  "refs",
  "tree",
  "wikis",
]);

function slugBefore(parts: readonly string[], ends: ReadonlySet<string>): string | undefined {
  const end = parts.findIndex((p, i) => i >= 2 && ends.has(p.toLowerCase()));
  const slug = (end === -1 ? parts : parts.slice(0, end)).join("/");
  return /^[\w.-]+(?:\/[\w.-]+)+$/.test(slug) ? slug.toLowerCase() : undefined;
}

/**
 * The repositories an address may name. On GitLab `group/sub/issues` is a project's own path or an old address of
 * `group/sub`'s issues: both are given, and only a repository the index holds is ever used.
 */
function repositoriesOfAddress(address: string): string[] {
  let path = address.split(/[?#"'`<>)]/, 1)[0] ?? "";
  while (/[.,;:!]$/.test(path)) path = path.slice(0, -1);
  const parts = path
    .split("/")
    .slice(3)
    .filter((p) => p !== "");
  const gitlab = /^https?:\/\/[^/]*gitlab/i.test(path);
  const slugs = [AFTER_REPOSITORY, ...(gitlab ? [GITLAB_RESERVED] : [])];
  return slugs.map((ends) => slugBefore(parts, ends)).filter((slug) => slug !== undefined);
}

/** The repositories a question may name, lower case: `owner/name`, a nested GitLab path, or an address. */
export function repositorySlugs(question: string): string[] {
  const out = new Set<string>();
  const words = question.replaceAll(/https?:\/\/\S+/gi, (address) => {
    for (const slug of repositoriesOfAddress(address)) out.add(slug);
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
  types: readonly string[],
  conditions: readonly (Condition | undefined)[],
  limit: number,
): Array<Omit<LocalContextItem, "rank">> {
  const given = conditions.filter((c) => c !== undefined);
  const rows = db
    .query(
      `SELECT id, service, type, title, body_preview, url, metadata
       FROM item
       WHERE type IN (${types.map(() => "?").join(", ")}) AND ${given.map((c) => c.sql).join(" AND ")}
       ORDER BY modified_at DESC, synced_at DESC, title ASC
       LIMIT ?`,
    )
    .all(...types, ...given.flatMap((c) => [...c.params]), limit) as Row[];
  return rows.map((row) => formatStoredItem(row));
}

const LISTED_TYPES = ["issue", "pr"] as const;

/** `url` from the first `/` after the host. */
const AFTER_SCHEME = "substr(lower(url), instr(url, '://') + 3)";
const URL_PATH = `substr(${AFTER_SCHEME}, instr(${AFTER_SCHEME}, '/'))`;

/** What follows the repository in the address of an issue or a pull request, on each forge. */
const ITEM_TABS = ["issues", "pull", "pull-requests", "-"] as const;

/** One `LIKE` on the address's path for each of {@link ITEM_TABS}. */
const IN_A_TAB = ITEM_TABS.map(() => String.raw`${URL_PATH} LIKE ? ESCAPE '\'`).join(" OR ");

/** Whether an issue or a pull request belongs to the repository. */
export function inRepository(slug: string): Condition {
  // `_` (legal in a slug) and `%` are LIKE wildcards: escape them, and say so with ESCAPE.
  const name = escapeLikeLiteral(slug);
  return {
    // The address too, with any host: a gateway serves one GitHub, github.com or an Enterprise Server. Its whole
    // path, or `acme/shop` would take the items of `org/acme/shop` and of `acme/shop/sub`.
    sql: String.raw`(lower(external_id) LIKE ? ESCAPE '\' OR lower(external_id) LIKE ? ESCAPE '\' OR ${IN_A_TAB})`,
    params: [`${name}#%`, `${name}!%`, ...ITEM_TABS.map((tab) => `/${name}/${tab}/%`)],
  };
}

/** The newest issues and pull requests of one repository, on any forge (or those in `services`). */
export function itemsOfRepository(
  db: Database,
  slug: string,
  by: {
    readonly services?: readonly string[] | undefined;
    readonly state?: AskedState | undefined;
    /** With `state`: also the items nothing says a state of. */
    readonly orUnknown?: boolean;
    readonly types?: readonly string[];
  },
  limit: number,
): Array<Omit<LocalContextItem, "rank">> {
  const forges = FORGES.filter((f) => by.services?.includes(f) ?? true);
  const state = by.state === undefined ? undefined : stateCondition(by.state);
  return select(
    db,
    by.types ?? LISTED_TYPES,
    [
      serviceCondition(forges, "service"),
      inRepository(slug),
      state === undefined || by.orUnknown !== true
        ? state
        : { sql: `COALESCE(${state.sql}, 1)`, params: state.params },
    ],
    limit,
  );
}

/** The newest issues and pull requests of these sources in one state. */
function itemsInState(
  db: Database,
  services: readonly string[],
  state: AskedState,
  types: readonly string[],
  limit: number,
): Array<Omit<LocalContextItem, "rank">> {
  return select(db, types, [serviceCondition(services, "service"), stateCondition(state)], limit);
}

export type Listing = {
  readonly pass: Extract<ContributingPass, { kind: "listed" }>;
  readonly items: Array<Omit<LocalContextItem, "rank">>;
};

/**
 * "What is open in acme/shop on GitLab?" asks for a list, not for the word "open". Nothing when the question names no
 * state, or neither an indexed repository nor a source: "what is open?" over every source is no list anyone can use.
 * `asked`: a list was asked for, also when no item is in it. Items of another state must not stand in for it.
 */
export function listByState(
  db: Database,
  want: {
    readonly slugs: readonly string[];
    readonly services: readonly string[] | undefined;
    readonly state: AskedState | undefined;
    readonly types: readonly string[];
  },
  limit: number,
): { readonly asked: boolean; readonly listings: Listing[] } {
  const { slugs, services, state, types } = want;
  if (state === undefined) return { asked: false, listings: [] };
  // A slug no row has is a file path or a date.
  const known = slugs.filter((slug) => itemsOfRepository(db, slug, { services }, 1).length > 0);
  if (known.length > 0) {
    const listings = known.flatMap((slug): Listing[] => {
      const items = itemsOfRepository(db, slug, { services, state, types }, limit);
      return items.length === 0 ? [] : [{ pass: { kind: "listed", slug, state }, items }];
    });
    return { asked: true, listings };
  }
  if (services === undefined) return { asked: false, listings: [] };
  const items = itemsInState(db, services, state, types, limit);
  return {
    asked: true,
    listings: items.length === 0 ? [] : [{ pass: { kind: "listed", state }, items }],
  };
}
