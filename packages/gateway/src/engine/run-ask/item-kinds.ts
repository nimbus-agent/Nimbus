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
import {
  cleanContextText,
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
  {
    type: "git_commit",
    singular: "commit",
    plural: "commits",
    names: (q) => hasWord(q, "commit|commits|committed"),
  },
  {
    type: "dependency",
    singular: "dependency",
    plural: "dependencies",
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
  return new Date(modifiedAt).toISOString();
}

/** The name of the item's author as it goes into the context, or nothing. Never an email. */
export function contextAuthor(localIndex: LocalIndex, sourceId: string): string | undefined {
  const name = cleanContextText(localIndex.itemAuthorName(sourceId) ?? "");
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
  /** The items to show, newest first within each kind, in the order of the kinds. */
  readonly items: ReadonlyArray<Omit<LocalContextItem, "rank">>;
  /** The index type each shown item was read as, by `sourceId`. */
  readonly typeById: ReadonlyMap<string, string>;
  /** Said in the context's header: one clause per kind that holds more than is shown. */
  readonly note: string;
};

/** What a turn that runs no kind pass has. */
export const NO_KIND_CONTEXT: KindContext = { items: [], typeById: new Map(), note: "" };

/**
 * The newest items of each kind `question` names, within the budget.
 *
 * `namePeople`: whether an author's name may be added. The caller says yes only when the answer
 * cannot leave the machine.
 */
export function gatherKindContext(
  localIndex: LocalIndex,
  question: string,
  limit: number,
  namePeople: boolean,
): KindContext {
  const kinds = ITEM_KINDS.filter((kind) => kind.names(question));
  if (kinds.length === 0) return NO_KIND_CONTEXT;
  const budgets = kindBudgets(kinds.length, limit);
  const items: Array<Omit<LocalContextItem, "rank">> = [];
  const typeById = new Map<string, string>();
  const clauses: string[] = [];
  kinds.forEach((kind, i) => {
    const budget = budgets[i] ?? 0;
    if (budget === 0) return;
    // One more than is shown, only to learn whether more exist. It never enters the context.
    const rows = localIndex.listItems({ types: [kind.type], limit: budget + 1 });
    const shown = rows.slice(0, budget);
    for (const row of shown) {
      if (typeById.has(row.indexPrimaryKey)) continue;
      const preview = cleanContextText(localIndex.getBodyPreview(row.indexPrimaryKey) ?? "");
      const url = cleanContextText(row.url ?? "");
      const date = contextDate(row.service, kind.type, row.modifiedAt);
      const author = namePeople ? contextAuthor(localIndex, row.indexPrimaryKey) : undefined;
      typeById.set(row.indexPrimaryKey, kind.type);
      items.push({
        sourceId: row.indexPrimaryKey,
        service: row.service,
        indexedType: kind.type,
        title: cleanContextText(row.name),
        ...(preview === ""
          ? {}
          : { preview: clipContextText(preview, LOCAL_CONTEXT_PREVIEW_MAX_CHARS) }),
        ...(url === "" ? {} : { url }),
        ...(date === undefined ? {} : { date }),
        ...(author === undefined ? {} : { author }),
      });
    }
    if (rows.length > budget && shown.length > 0) {
      clauses.push(
        shown.length === 1
          ? `the newest ${kind.singular} is included`
          : `the ${String(shown.length)} newest ${kind.plural} are included`,
      );
    }
  });
  return {
    items,
    typeById,
    note: clauses.length === 0 ? "" : ` (${clauses.join(", ")}, the index holds more)`,
  };
}
