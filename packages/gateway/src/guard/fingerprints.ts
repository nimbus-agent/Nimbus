import type { Database } from "bun:sqlite";
import { dbRun, dbStmtRun, dbTransaction } from "../db/write.ts";
import { parseFromHeaderForPerson } from "../people/parse-from-header.ts";
import { getPersonById } from "../people/person-store.ts";
import { isCustomerItem } from "./customer-mark.ts";
import {
  type Candidate,
  extractIdentifiers,
  extractNameFields,
  extractTextRuns,
  type GuardKind,
} from "./extract.ts";
import { type GuardContext, getGuardContext } from "./guard-context.ts";
import { guardHash } from "./guard-hash.ts";
import { noteGuardMetaWrite } from "./guard-meta-generation.ts";
import { isOwnSender } from "./own-domains.ts";
import { requestGuardStaleRepair } from "./stale-repair.ts";
import { winnowRunHashes } from "./winnow.ts";

/** How many text-run hashes of an unmarked item feed the "too common to mean anything" set. */
export const GUARD_COMMON_SAMPLE = 200;

const NAME_METADATA_KEYS = ["customer_name", "source_author_name", "person_name"] as const;
const MAX_METADATA_DEPTH = 4;

export interface GuardItemInput {
  service: string;
  type: string;
  title: string;
  body?: string | null;
  bodyPreview?: string | null;
  authorId?: string | null;
  metadata?: Record<string, unknown>;
}

function metadataStrings(value: unknown, out: string[], depth = 0): void {
  if (typeof value === "string") out.push(value);
  else if (depth < MAX_METADATA_DEPTH && value !== null && typeof value === "object") {
    for (const v of Object.values(value)) metadataStrings(v, out, depth + 1);
  }
}

/** Display-name fields: the named metadata keys, the Gmail `From` header and the Outlook sender's person. */
// lane-census: scope=email service=gmail
function nameFieldValues(db: Database, row: GuardItemInput): string[] {
  const names: string[] = [];
  const meta = row.metadata ?? {};
  for (const key of NAME_METADATA_KEYS) {
    const v = meta[key];
    if (typeof v === "string") names.push(v);
  }
  if (row.service === "gmail" && typeof meta["from"] === "string") {
    const display = parseFromHeaderForPerson(meta["from"]).displayName;
    if (display !== undefined) names.push(display);
  }
  if (row.service === "outlook" && typeof row.authorId === "string" && row.authorId !== "") {
    const display = getPersonById(db, row.authorId)?.displayName;
    if (typeof display === "string") names.push(display);
  }
  return names;
}

function bodyText(row: GuardItemInput): string {
  return row.body ?? row.bodyPreview ?? "";
}

function candidatesFor(
  db: Database,
  row: GuardItemInput,
  isOwn: (email: string) => boolean,
): Candidate[] {
  const texts = [row.title, bodyText(row)];
  metadataStrings(row.metadata, texts);
  const out: Candidate[] = [];
  for (const t of texts) {
    for (const c of extractIdentifiers(t)) {
      if (c.kind === "email" && isOwn(c.norm)) continue;
      if (c.kind === "email" || c.kind === "phone") out.push(c);
    }
  }
  out.push(...extractNameFields(nameFieldValues(db, row)));
  return out;
}

function runsFor(row: GuardItemInput, limit = Number.POSITIVE_INFINITY): Candidate[] {
  const title = extractTextRuns(row.title, limit);
  return [...title, ...extractTextRuns(bodyText(row), limit - title.length)];
}

/** What one item's rewrite stored: whether it is customer data, and its rows per kind. */
export interface FingerprintWrite {
  marked: boolean;
  kinds: Record<GuardKind, number>;
}

/**
 * Rewrites one item's fingerprints in a savepoint under the given context: a failure rolls back to the
 * previous rows. Emails, phones and names are all stored; text runs only as their winnowed subset
 * (`winnow.ts`). The index path and the rebuild both come here, so they store the same rows.
 */
export function writeItemFingerprints(
  db: Database,
  ctx: GuardContext,
  itemId: string,
  row: GuardItemInput,
): FingerprintWrite {
  let marked = false;
  const kinds: Record<GuardKind, number> = { email: 0, phone: 0, name: 0, text: 0 };
  dbTransaction(db, () => {
    dbRun(db, "DELETE FROM guard_fp WHERE item_id = ?", [itemId]);
    marked = isCustomerItem(
      {
        service: row.service,
        type: row.type,
        authorId: row.authorId ?? null,
        ...(row.metadata === undefined ? {} : { metadata: row.metadata }),
      },
      ctx.own,
      (id) => getPersonById(db, id)?.canonicalEmail ?? null,
    );
    if (!marked) {
      const insert = db.query("INSERT OR IGNORE INTO guard_common (hash) VALUES (?)");
      for (const c of runsFor(row, GUARD_COMMON_SAMPLE)) {
        dbStmtRun(insert, guardHash(ctx.salt, "text", c.norm));
      }
      return;
    }
    const rows = new Map<string, { kind: GuardKind; hash: Uint8Array }>();
    const add = (kind: GuardKind, hash: Uint8Array): void => {
      rows.set(`${kind}:${Buffer.from(hash).toString("hex")}`, { kind, hash });
    };
    for (const c of candidatesFor(db, row, (email) => isOwnSender(ctx.own, email))) {
      add(c.kind, guardHash(ctx.salt, c.kind, c.norm));
    }
    const runs = runsFor(row).map((c) => guardHash(ctx.salt, "text", c.norm));
    for (const hash of winnowRunHashes(runs)) add("text", hash);
    const insert = db.query(
      "INSERT OR IGNORE INTO guard_fp (hash, kind, item_id) VALUES (?, ?, ?)",
    );
    for (const r of rows.values()) {
      dbStmtRun(insert, r.hash, r.kind, itemId);
      kinds[r.kind]++;
    }
  });
  return { marked, kinds };
}

/**
 * Rewrites one item's fingerprints. Does nothing before boot has set the guard context (a process with no
 * guard, such as a test); in a gateway the context is set before anything indexes and never cleared.
 */
export function refreshItemFingerprints(db: Database, itemId: string, row: GuardItemInput): void {
  const ctx = getGuardContext();
  if (ctx === undefined) return;
  writeItemFingerprints(db, ctx, itemId, row);
}

/** The columns of a stored `item` row the fingerprinting reads. */
export interface StoredItemRow {
  service: string;
  type: string;
  title: string;
  body: string | null;
  body_preview: string | null;
  author_id: string | null;
  metadata: string | null;
}

export const STORED_ITEM_COLUMNS = "service, type, title, body, body_preview, author_id, metadata";

/** A stored row as fingerprint input; unreadable metadata is fingerprinted as absent. */
export function guardInputFromRow(r: StoredItemRow): GuardItemInput {
  let metadata: Record<string, unknown> = {};
  try {
    const parsed: unknown = JSON.parse(r.metadata ?? "{}");
    if (parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)) {
      metadata = parsed as Record<string, unknown>;
    }
  } catch {
    // unreadable metadata: fingerprint without it
  }
  return {
    service: r.service,
    type: r.type,
    title: r.title,
    body: r.body,
    bodyPreview: r.body_preview,
    authorId: r.author_id,
    metadata,
  };
}

/** Re-fingerprints stored items from their rows (after something rewrote their bodies); a failure marks the guard stale. */
export function refreshStoredItemFingerprints(db: Database, itemIds: readonly string[]): void {
  const read = db.query(`SELECT ${STORED_ITEM_COLUMNS} FROM item WHERE id = ?`);
  for (const id of itemIds) {
    const r = read.get(id) as StoredItemRow | null;
    if (r === null) continue;
    try {
      refreshItemFingerprints(db, id, guardInputFromRow(r));
    } catch {
      markGuardStaleAndRepair(db);
    }
  }
}

/** Removes one item's fingerprints and its reveal. */
export function deleteItemGuardRows(db: Database, itemId: string): void {
  deleteGuardRowsForItems(db, [itemId]);
}

const DELETE_CHUNK = 500;

/** The guard tables have no `service` column, so a service erasure passes the item ids it collected. */
export function deleteGuardRowsForItems(db: Database, itemIds: readonly string[]): void {
  for (let i = 0; i < itemIds.length; i += DELETE_CHUNK) {
    const chunk = itemIds.slice(i, i + DELETE_CHUNK);
    const marks = chunk.map(() => "?").join(",");
    dbRun(db, `DELETE FROM guard_fp WHERE item_id IN (${marks})`, chunk);
    dbRun(db, `DELETE FROM guard_reveal WHERE item_id IN (${marks})`, chunk);
  }
}

/** Marks the fingerprints stale after a failed refresh; the boot rebuild repairs them. Never throws. */
export function markGuardStale(db: Database): void {
  noteGuardMetaWrite();
  try {
    dbRun(db, "INSERT OR REPLACE INTO guard_meta (key, value) VALUES ('stale', '1')");
  } catch {
    // The index itself is failing; the item write path must still not throw from here.
  }
}

/**
 * `markGuardStale`, then a request for the background rebuild (`stale-repair.ts`), for a failure at runtime.
 * A failing rebuild itself calls `markGuardStale` alone.
 */
export function markGuardStaleAndRepair(db: Database): void {
  markGuardStale(db);
  requestGuardStaleRepair();
}
