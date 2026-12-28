/**
 * A question that names a KIND of indexed item gets the newest items of that kind.
 *
 * The other context passes find items by the question's words. "When was the last commit?" holds
 * no word a commit holds: a commit's title is its subject line, and a dependency's is
 * `name@version`. So the index held the commits and the model was told nothing about them.
 *
 * This is not the removed search with no term (see `local-context.ts`, F1), which handed the model
 * whatever was recent. It runs only when the question itself names the kind, it adds only items
 * of that kind, and it takes at most half the context.
 */

import type { LocalIndex } from "../../index/local-index.ts";
import { serviceCondition } from "../../index/service-filter.ts";
import { cleanContextText } from "../item-state.ts";
import {
  clipContextText,
  LOCAL_CONTEXT_PREVIEW_MAX_CHARS,
  type LocalContextItem,
} from "./context-item.ts";

/** A person's name in the context is clipped to this: a git author name is untrusted text. */
const AUTHOR_MAX_CHARS = 80;

/** One kind of item a question can name. */
type ItemKind = {
  /** The index type the items carry. */
  readonly type: string;
  /** What the header calls one of them, and several. */
  readonly singular: string;
  readonly plural: string;
  /** Whether `modified_at` orders them by their own time. Only then may they be called the newest. */
  readonly ownTime: boolean;
  readonly names: (question: string) => boolean;
};

const hasWord = (question: string, words: string): boolean =>
  new RegExp(String.raw`\b(?:${words})\b`, "i").test(question);

/**
 * The kinds, in the order they are shown. The one place to add another.
 *
 * `depend` alone is not enough: "what does the deploy depend on?" is not about packages.
 */
const ITEM_KINDS: readonly ItemKind[] = [
  // Commits of local repositories: no sync stores a forge's commits as items (`commit`).
  {
    type: "git_commit",
    singular: "commit",
    plural: "commits",
    ownTime: true,
    names: (q) => hasWord(q, "commit|commits|committed"),
  },
  {
    type: "dependency",
    singular: "dependency",
    plural: "dependencies",
    ownTime: false,
    names: (q) =>
      hasWord(q, "dependency|dependencies") ||
      (hasWord(q, "depend|depends") && hasWord(q, "package|packages|npm|library|libraries")),
  },
];

/** The index types of the kinds `question` names, in the order they are shown. */
export function questionItemKinds(question: string): string[] {
  return ITEM_KINDS.filter((kind) => kind.names(question)).map((kind) => kind.type);
}

/**
 * The (service, type) pairs whose `modified_at` is the time of the thing itself, each verified in
 * its writer. A list of what is known, not of exceptions: many sync writers store the time of the
 * SYNC there, and a sync time shown to a model as an item's date is a false fact.
 *
 * - `filesystem` / `git_commit`: the committer time (`connectors/filesystem-v2-sync/history.ts`).
 */
const OWN_TIME_PAIRS: ReadonlySet<string> = new Set(["filesystem\u0000git_commit"]);

/** `modifiedAt` as an ISO instant, for an item whose stored time is its own; otherwise nothing. */
export function contextDate(
  service: string,
  type: string,
  modifiedAt: number | undefined,
): string | undefined {
  if (modifiedAt === undefined || !Number.isFinite(modifiedAt) || modifiedAt <= 0) return undefined;
  if (!OWN_TIME_PAIRS.has(`${service}\u0000${type}`)) return undefined;
  // A finite number can still be no date: a commit time is whatever its writer put there.
  const date = new Date(modifiedAt);
  return Number.isNaN(date.getTime()) ? undefined : date.toISOString();
}

/**
 * The name of the item's author as it goes into the context, or nothing. Never an email: a git
 * author name is whatever its writer typed, an address included, so a word holding an `@` is dropped.
 */
export function contextAuthor(localIndex: LocalIndex, sourceId: string): string | undefined {
  const name = cleanContextText(localIndex.itemAuthorName(sourceId) ?? "")
    .split(" ")
    .filter((word) => !word.includes("@"))
    .join(" ");
  return name === "" ? undefined : clipContextText(name, AUTHOR_MAX_CHARS);
}

/**
 * How many kind items the context may hold, per matched kind: half the limit between them, the
 * earlier kinds taking the odd ones. Nothing when the limit is 1: the one item is a keyword hit.
 */
export function kindBudgets(kindCount: number, limit: number): number[] {
  const total = Math.floor(limit / 2);
  if (kindCount <= 0) return [];
  const each = Math.floor(total / kindCount);
  const extra = total - each * kindCount;
  return Array.from({ length: kindCount }, (_, i) => each + (i < extra ? 1 : 0));
}

export type KindContext = {
  /** The items to show, by stored time within each kind (newest first), in the order of the kinds. */
  readonly items: ReadonlyArray<Omit<LocalContextItem, "rank">>;
  /** The index type each shown item was read as, by `sourceId`. */
  readonly typeById: ReadonlyMap<string, string>;
  /** The kinds those items are of, in their order. */
  readonly kinds: readonly GatheredKind[];
  /** How many items of the shown kinds the index holds. */
  readonly total: number;
};

type GatheredKind = Pick<ItemKind, "type" | "singular" | "plural" | "ownTime"> & {
  /** How many the index holds, and how many of the newest this pass took. */
  readonly held: number;
  readonly taken: number;
};

/** What a turn that runs no kind pass has. */
export const NO_KIND_CONTEXT: KindContext = {
  items: [],
  typeById: new Map(),
  kinds: [],
  total: 0,
};

function includedClause(kind: GatheredKind, given: number): string {
  const n = String(given);
  if (!kind.ownTime) {
    return given === 1 ? `one ${kind.singular} is included` : `${n} ${kind.plural} are included`;
  }
  const newest =
    kind.taken === 1
      ? `the newest ${kind.singular}`
      : `the ${String(kind.taken)} newest ${kind.plural}`;
  // What the words found besides is older than some that are left out.
  if (given > kind.taken) return `${n} ${kind.plural} are included, ${newest} among them`;
  return `${newest} ${given === 1 ? "is" : "are"} included`;
}

/**
 * What is said of the kinds the index holds more of than `shown` gives. Counted over everything
 * shown: the question's words can bring in an item of the kind that is not among its newest.
 *
 * `note`: for the context's header. `share`: "4 of the 25 indexed commits". `given`: how many of the
 * shown items are of any named kind.
 */
export function kindShares(
  context: KindContext,
  shown: readonly Pick<LocalContextItem, "indexedType">[],
): { readonly note: string; readonly share?: string; readonly given: number } {
  const counted = context.kinds.map((kind) => ({
    kind,
    given: shown.filter((item) => item.indexedType === kind.type).length,
  }));
  const given = counted.reduce((sum, c) => sum + c.given, 0);
  const cut = counted.filter((c) => c.kind.held > c.given);
  if (cut.length === 0) return { note: "", given };
  const clauses = cut.map((c) => includedClause(c.kind, c.given));
  const shares = cut.map(
    (c) => `${String(c.given)} of the ${String(c.kind.held)} indexed ${c.kind.plural}`,
  );
  return {
    note: ` (${clauses.join(", ")}, the index holds more)`,
    share: shares.join(" and "),
    given,
  };
}

function countOfType(
  localIndex: LocalIndex,
  type: string,
  services: readonly string[] | undefined,
): number {
  const within = serviceCondition(services, "service");
  const also = within === undefined ? "" : ` AND ${within.sql}`;
  const row = localIndex
    .getDatabase()
    .query(`SELECT COUNT(*) AS n FROM item WHERE type = ?${also}`)
    .get(type, ...(within?.params ?? [])) as { n: number };
  return row.n;
}

/** One listed row as a context item of the kind `type`; its author only when `namePeople`. */
function kindItem(
  localIndex: LocalIndex,
  row: ReturnType<LocalIndex["listItems"]>[number],
  type: string,
  namePeople: boolean,
): Omit<LocalContextItem, "rank"> {
  const preview = cleanContextText(localIndex.getBodyPreview(row.indexPrimaryKey) ?? "");
  const url = cleanContextText(row.url ?? "");
  const date = contextDate(row.service, type, row.modifiedAt);
  const author = namePeople ? contextAuthor(localIndex, row.indexPrimaryKey) : undefined;
  return {
    sourceId: row.indexPrimaryKey,
    service: row.service,
    indexedType: type,
    title: cleanContextText(row.name),
    ...(preview === ""
      ? {}
      : { preview: clipContextText(preview, LOCAL_CONTEXT_PREVIEW_MAX_CHARS) }),
    ...(url === "" ? {} : { url }),
    ...(date === undefined ? {} : { date }),
    ...(author === undefined ? {} : { author }),
  };
}

/**
 * The newest items of each kind `question` names, within the budget.
 *
 * `namePeople`: whether an author's name may be added. The caller says yes only when the answer
 * cannot leave the machine. `services`: the only sources read, when the question names them.
 */
export function gatherKindContext(
  localIndex: LocalIndex,
  question: string,
  limit: number,
  by: { readonly namePeople: boolean; readonly services?: readonly string[] | undefined },
): KindContext {
  const kinds = ITEM_KINDS.filter((kind) => kind.names(question));
  // An empty list of sources matches nothing; `listItems` would read it as no limit.
  if (kinds.length === 0 || by.services?.length === 0) return NO_KIND_CONTEXT;
  const budgets = kindBudgets(kinds.length, limit);
  const items: Array<Omit<LocalContextItem, "rank">> = [];
  const typeById = new Map<string, string>();
  const gathered: GatheredKind[] = [];
  let total = 0;
  kinds.forEach((kind, i) => {
    const budget = budgets[i] ?? 0;
    if (budget === 0) return;
    const shown = localIndex.listItems({
      types: [kind.type],
      limit: budget,
      ...(by.services === undefined ? {} : { services: by.services }),
    });
    const held = countOfType(localIndex, kind.type, by.services);
    total += held;
    for (const row of shown) {
      if (typeById.has(row.indexPrimaryKey)) continue;
      typeById.set(row.indexPrimaryKey, kind.type);
      items.push(kindItem(localIndex, row, kind.type, by.namePeople));
    }
    if (shown.length > 0) {
      const { type, singular, plural, ownTime } = kind;
      gathered.push({ type, singular, plural, ownTime, held, taken: shown.length });
    }
  });
  return { items, typeById, kinds: gathered, total };
}
