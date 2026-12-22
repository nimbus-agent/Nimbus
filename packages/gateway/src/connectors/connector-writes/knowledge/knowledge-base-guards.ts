// The guards that let a knowledge-base write create a page only under the configured parent.

import { beforeReplyJson } from "../before-select.ts";
import { canonicalNotionId, KNOWLEDGE_BASE_CHILD_REFUSAL } from "../model-write-refusals.ts";
import type { BeforeGuardContext, BeforeStateGuard, TribalKbConfig } from "../types.ts";
import { ownRecord } from "./reply-record.ts";

// ---------------------------------------------------------------------------------------------
// The KB-child guard (owner ruling OR-B3-3, plan R11): the model may not update or append to a page
// whose parent is the Nimbus knowledge-base destination (the tribal capture gate is its only
// writer, I25). The page's current parent is read at call time by the row's own before read, and
// the KB destination comes from the runner's frozen config snapshot. It APPLIES whenever that
// service's KB destination is configured, or the config cannot be read (any page could be in the
// KB, so the input alone can never rule it out); with no KB of that service it does not apply.
// When it applies, anything but a proof that the page is outside the KB refuses (fail closed).
// Stated bounds: the parent can change between the read and the write; the KB page itself is
// caught earlier by the exact-id rule (`modelWriteRefusal`); a comment on a KB page, and a page
// created under one, is not guarded (OR-B3-3 names updates and appends).
// ---------------------------------------------------------------------------------------------

/** The parent types proven outside any database, so outside the KB (an allowlist, fail closed). */
const NOTION_NON_DATABASE_PARENTS: ReadonlySet<string> = new Set([
  "page_id",
  "workspace",
  "block_id",
]);

/**
 * The Notion guard's `allows`: true only when the reply's own `page.parent` is a plain object whose
 * `type` is `page_id`, `workspace` or `block_id`, or is a `database_id` parent whose canonical id
 * differs from the KB database's. Any other parent type is refused: a newer Notion API version
 * reports a page in a database with `data_source_id`, and the connector may bump its version pin.
 * No Notion KB in `kb`, a missing `page` or `parent`, a database parent without an id, an
 * unparseable or error reply: false. (For a block append the read is `notion_page_get` on
 * `parentBlockId`, so with a Notion KB configured the model can append only to PAGES: a block id
 * fails the page GET and is refused.)
 */
export function notionKbChildAllowed(reply: unknown, kb: TribalKbConfig | undefined): boolean {
  if (kb?.unreadable === true) return false;
  const db = kb?.notion?.databaseId;
  if (typeof db !== "string") return false;
  try {
    const parent = ownRecord(ownRecord(beforeReplyJson(reply), "page"), "parent");
    if (parent === undefined) return false;
    const type = parent["type"];
    if (typeof type === "string" && NOTION_NON_DATABASE_PARENTS.has(type)) return true;
    if (type !== "database_id") return false;
    const id = parent["database_id"];
    return typeof id === "string" && canonicalNotionId(id) !== canonicalNotionId(db);
  } catch {
    return false;
  }
}

/** A Confluence content id (decimal digits, trimmed) without leading zeros; else `undefined`. */
function canonicalConfluenceId(v: unknown): string | undefined {
  if (typeof v !== "string") return undefined;
  const t = v.trim();
  if (!/^\d+$/.test(t)) return undefined;
  const c = t.replace(/^0+/, "");
  return c === "" ? undefined : c;
}

/** An own `id` of `v`, read as evidence: a canonical string id, or a safe integer as its digits. */
function confluenceEvidenceId(v: unknown): string | undefined {
  if (typeof v !== "object" || v === null || Array.isArray(v) || !Object.hasOwn(v, "id")) {
    return undefined;
  }
  const id: unknown = (v as Record<string, unknown>)["id"];
  return canonicalConfluenceId(
    typeof id === "number" && Number.isSafeInteger(id) ? String(id) : id,
  );
}

interface ConfluenceAncestors {
  /** The evidence id of every entry that has one (a match among them refuses). */
  readonly ids: readonly string[];
  /**
   * Whether EVERY entry is a plain object with a canonical STRING `id`. False when any entry is
   * a non-object, has no `id`, a `null` id (0.5.0's form for an id Confluence did not send as a
   * string), a number or a non-canonical string: one unknown ancestor could be the KB parent.
   */
  readonly complete: boolean;
}

/** The reply's `ancestors`; `undefined` when it is absent (0.4.0) or not an array. */
function confluenceAncestors(j: unknown): ConfluenceAncestors | undefined {
  if (typeof j !== "object" || j === null || !Object.hasOwn(j, "ancestors")) return undefined;
  const ancestors: unknown = (j as Record<string, unknown>)["ancestors"];
  if (!Array.isArray(ancestors)) return undefined;
  const ids: string[] = [];
  let complete = true;
  for (const a of ancestors as unknown[]) {
    const id = confluenceEvidenceId(a);
    if (id === undefined) {
      complete = false;
      continue;
    }
    ids.push(id);
    // A safe-integer id is evidence (above) but not the string form 0.5.0 sends: incomplete.
    if (typeof (a as Record<string, unknown>)["id"] !== "string") complete = false;
  }
  return { ids, complete };
}

/**
 * The Confluence guard's `allows`. 0.5.0's `confluence_page_get` expands `ancestors` as
 * `Array<{ id: string | null; title: string | null }>`, top-level page first, direct parent last.
 * In order:
 *  1. Evidence of the KB parent refuses in EVERY space: the reply's own `id`, or any ancestor's
 *     id (a string, or a safe integer, even beside malformed entries), canonically equal to the
 *     KB parent page (decimal, trimmed, leading zeros dropped). Any depth, any order: stricter
 *     than a direct parent. A space key that names another space does not outweigh it (a KB
 *     parent configured with the wrong `spaceKey`).
 *  2. A string `space.key` naming another space than the KB's (trimmed, case-insensitive) allows:
 *     Confluence ancestors never cross spaces, so the space alone proves the page outside the KB,
 *     whatever its `ancestors` look like (the space check still applies).
 *  3. In the KB space it allows only when `ancestors` proves the page is not under the KB parent:
 *     an array whose every entry is an object with a canonical string `id`, none of them the
 *     parent. `ancestors` absent (0.4.0, or a server that ignored the expand), not an array, or
 *     with any malformed or `null`-id entry: refused (fail closed). A KB parent id that is not
 *     canonical cannot be compared: refused in the KB space.
 * No Confluence KB in `kb`, no space key, an unparseable or error reply: false. The KB page itself
 * is caught earlier by the exact-id rule on the input (`modelWriteRefusal`); step 1 repeats it on
 * the reply.
 */
export function confluenceKbChildAllowed(reply: unknown, kb: TribalKbConfig | undefined): boolean {
  if (kb?.unreadable === true) return false;
  const c = kb?.confluence;
  if (c === undefined) return false;
  try {
    const j = beforeReplyJson(reply);
    const parent = canonicalConfluenceId(c.parentPageId);
    const ancestors = confluenceAncestors(j);
    if (parent !== undefined) {
      if (confluenceEvidenceId(j) === parent) return false;
      if (ancestors?.ids.includes(parent) === true) return false;
    }
    const space = ownRecord(j, "space")?.["key"];
    if (typeof space !== "string") return false;
    if (space.trim().toLowerCase() !== c.spaceKey.trim().toLowerCase()) return true;
    return parent !== undefined && ancestors?.complete === true;
  } catch {
    return false;
  }
}

/** The KB-child guard for a Notion page update or block append. */
export const NOTION_KB_CHILD_GUARD: BeforeStateGuard = {
  reason: KNOWLEDGE_BASE_CHILD_REFUSAL,
  appliesTo: (_picked, ctx: BeforeGuardContext | undefined) =>
    ctx === undefined || ctx.kb?.unreadable === true || ctx.kb?.notion !== undefined,
  allows: (reply, _picked, _alsoReply, ctx) => notionKbChildAllowed(reply, ctx?.kb),
};

/** The KB-child guard for a Confluence page update or append. */
export const CONFLUENCE_KB_CHILD_GUARD: BeforeStateGuard = {
  reason: KNOWLEDGE_BASE_CHILD_REFUSAL,
  appliesTo: (_picked, ctx: BeforeGuardContext | undefined) =>
    ctx === undefined || ctx.kb?.unreadable === true || ctx.kb?.confluence !== undefined,
  allows: (reply, _picked, _alsoReply, ctx) => confluenceKbChildAllowed(reply, ctx?.kb),
};
