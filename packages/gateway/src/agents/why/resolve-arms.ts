/** The three ways a why question is asked (a ref, an item, a pull request) resolved to one lane input. */

import type { Database } from "bun:sqlite";
import { resolveItemByUrl } from "../../index/resolve-by-url.ts";
import type { BlameLookup } from "../../security/blame-store.ts";
import { ensureBlameLine } from "../_lib/blame-on-demand.ts";
import { resolvePrSubject } from "../_lib/pr-subject.ts";
import { findPrForSha } from "../_lib/why-lookups.ts";
import { parseRef, resolveWhySubject } from "../_lib/why-subject.ts";
import {
  isWhyItemInput,
  isWhyPrInput,
  type WhyInput,
  type WhyRefInput,
} from "../_lib/why-types.ts";
import type { LaneInput, PrForSha, WhyContext, WhyLaneResolution } from "./lane-types.ts";

/** The `--pr` arm: resolve the change subject and the PR shape the lanes consume. */
function resolvePrArm(db: Database, prUrl: string): WhyLaneResolution {
  const resolved = resolvePrSubject(db, prUrl);
  return {
    subject: null,
    blame: null,
    pr: resolved.ok
      ? {
          entityId: resolved.subject.entityId,
          number: resolved.subject.number,
          title: resolved.subject.title,
          url: resolved.subject.url,
          modifiedAt: resolved.subject.modifiedAt,
        }
      : null,
    // null, not absent: the caller asked about a change and we could not name it.
    changeSubject: resolved.ok ? resolved.subject : null,
    itemSubject: undefined,
    itemEntityId: null,
    queryRef: prUrl,
    queryLine: null,
  };
}

/**
 * The `itemUrl` arm: resolve the indexed item the lanes answer about.
 *
 * Two lookups, not one. `resolveItemByUrl` answers from the `item` table, but every
 * lane on this arm traverses `graph_relation`, which hangs off a `graph_entity` — and
 * `syncGraphFromIndexedItem` writes no entity for a type outside
 * `ITEM_LINKED_ENTITY_TYPES` / `GRAPH_SYNC_BY_TYPE`. A Confluence page (`type: "page"`)
 * is exactly that case: fully indexed, resolvable by URL, and with nothing for a lane to
 * walk.
 *
 * So "resolved, but no entity" is a MISS here. Returning a subject without an entity
 * would name an item the lanes then answer nothing about, which reads to a caller as
 * "no context exists" rather than "this kind of item carries none".
 */
/**
 * The PR that `resolves` this item, or null.
 *
 * The INVERSE of `ticketRowsForPr`'s traversal: that one walks `resolves` outward from a
 * `pr` entity to find the issues a change closed, this one walks inward from the issue to
 * find the change that closed it. The direction is the whole difference between the two
 * arms, and it is why the item arm could not simply reuse the PR arm's queries.
 */
// lane-census: scope=pr
function prResolvingItem(db: Database, itemEntityId: string): PrForSha | null {
  const row = db
    .query(
      `SELECT pe.id AS entity_id, i.title AS title, i.url AS url, i.modified_at AS modified_at,
              json_extract(i.metadata, '$.number') AS number
         FROM graph_relation r
         JOIN graph_entity pe ON pe.id = r.from_id AND pe.type = 'pr'
         JOIN item i ON i.id = pe.external_id
        WHERE r.to_id = ? AND r.type = 'resolves'
        ORDER BY i.modified_at DESC, pe.id ASC
        LIMIT 1`,
    )
    .get(itemEntityId) as {
    entity_id: string;
    title: string;
    url: string | null;
    modified_at: number;
    number: number | null;
  } | null;
  if (row === null) return null;
  return {
    entityId: row.entity_id,
    number: row.number,
    title: row.title,
    url: row.url,
    modifiedAt: row.modified_at,
  };
}

function resolveItemArm(db: Database, itemUrl: string): WhyLaneResolution {
  const miss: WhyLaneResolution = {
    subject: null,
    blame: null,
    pr: null,
    changeSubject: undefined,
    // null, not absent: the caller asked about an item and we could not name it.
    itemSubject: null,
    itemEntityId: null,
    queryRef: itemUrl,
    queryLine: null,
  };

  const resolved = resolveItemByUrl(db, itemUrl);
  if (!resolved.found) return miss;
  const item = resolved.item;

  // Constrained by type as well as external_id: `deterministicGraphEntityId` hashes
  // (type, externalId), so one external id can legitimately exist under more than one
  // type and a bare external_id lookup could return the wrong node.
  const entity = db
    .query("SELECT id FROM graph_entity WHERE external_id = ? AND type = ? LIMIT 1")
    .get(item.id, item.type) as { id?: string } | null;
  if (entity?.id === undefined) return miss;

  const numberRow = db
    .query("SELECT json_extract(metadata, '$.number') AS number FROM item WHERE id = ? LIMIT 1")
    .get(item.id) as { number: number | null } | null;

  return {
    subject: null,
    blame: null,
    // The PR that resolved this item, if one did — the inverse of the traversal the
    // prUrl arm makes. Populating `pr` here rather than teaching four lanes about items
    // is what keeps this arm small: `subPullRequest`, `subTicket`, `subDiscussion` and
    // `subDriver` already answer from `lane.pr`, and "the change that closed this issue"
    // is exactly what a `why` question about an issue is asking for.
    pr: prResolvingItem(db, entity.id),
    changeSubject: undefined,
    itemSubject: {
      itemId: item.id,
      entityId: entity.id,
      number: numberRow?.number ?? null,
      // `ResolveCandidate.url` is nullable and `WhyItemSubject.url` matches it. NOT a
      // fallback to `itemUrl`: that would substitute the URL we were asked with for the
      // one the item carries — a fabricated field inside a subject.
      url: item.url,
      title: item.title,
      // `modified_at` is `number` on a found candidate, not nullable. No `??` here.
      modifiedAt: item.modified_at,
      service: item.service,
      type: item.type,
    },
    itemEntityId: entity.id,
    queryRef: itemUrl,
    queryLine: null,
  };
}

/**
 * The ref arm. Resolve-once design: two lanes need the blamed SHA, and running `ensureBlameLine`
 * inside parallel sub-agents could double-spawn on a cold line. Resolve it here, once, and hand
 * the result to every lane.
 */
async function resolveRefArm(input: WhyRefInput, ctx: WhyContext): Promise<WhyLaneResolution> {
  const subject = resolveWhySubject(ctx.db, ctx.roots, input);
  let blame: BlameLookup | null = null;
  if (subject !== null && subject.lineNo !== null) {
    blame = await ensureBlameLine(
      ctx.db,
      { repoRoot: subject.repoRoot, filePath: subject.filePath },
      subject.lineNo,
      ctx.spawn,
    );
  }
  return {
    subject,
    blame,
    pr: blame === null ? null : findPrForSha(ctx.db, blame.commitSha),
    changeSubject: undefined,
    itemSubject: undefined,
    itemEntityId: null,
    queryRef: input.ref,
    queryLine: input.line ?? parseRef(input.ref).line,
  };
}

/** Which arm a request names. One place, so the dispatch and `LaneInput.arm` cannot disagree. */
export function armOf(input: WhyInput): LaneInput["arm"] {
  if (isWhyPrInput(input)) return "change";
  return isWhyItemInput(input) ? "item" : "ref";
}

/**
 * Which arm resolves this input's subject.
 *
 * The three arms are mutually exclusive and ORDERED — `isWhyPrInput` before `isWhyItemInput`
 * before the ref fallback — so the fallback is genuinely a fallback rather than a fourth case.
 * Written as guarded early returns rather than a chained conditional so that ordering is the
 * shape of the function instead of something a reader reconstructs from indentation.
 */
export async function resolveArm(input: WhyInput, ctx: WhyContext): Promise<WhyLaneResolution> {
  if (isWhyPrInput(input)) return resolvePrArm(ctx.db, input.prUrl);
  if (isWhyItemInput(input)) return resolveItemArm(ctx.db, input.itemUrl);
  return resolveRefArm(input, ctx);
}

/**
 * The subject's timestamp, taken from the arm that resolved it and from nowhere else.
 *
 * Computed per-arm rather than through one shared nullish chain: on the ref arm
 * `blame.authorTimeMs` can itself be null (no `author-time` line in the `git blame
 * --line-porcelain` output) while `pr` is still non-null — a shared
 * `blame?.authorTimeMs ?? pr?.modifiedAt ?? null` would silently borrow the PR's timestamp
 * for a ref-arm answer, which is a different (and wrong) answer, not a missing one. The item
 * arm takes its own timestamp for the same reason, rather than borrowing the PR's. Written as
 * a switch over the arm so that "one arm, one source" is the shape of the function.
 */
export function occurredAtOf(
  arm: LaneInput["arm"],
  sources: Pick<WhyLaneResolution, "blame" | "pr" | "itemSubject">,
): number | null {
  switch (arm) {
    case "item":
      return sources.itemSubject?.modifiedAt ?? null;
    case "change":
      return sources.pr?.modifiedAt ?? null;
    default:
      return sources.blame?.authorTimeMs ?? null;
  }
}
