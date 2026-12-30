/** The morning briefing's unread mail, grouped into threads across Gmail and Outlook. */

import type { Database } from "bun:sqlite";
import { codeUnitCompare } from "../../util/code-unit-compare.ts";
import { parseJsonObject } from "../../util/json-object.ts";
import { type Meta, strOf } from "./briefing-meta.ts";

const MAIL_SCAN_CAP = 5_000;
const MAIL_WINDOW_MS = 7 * 86_400_000;

// ---- mail ---------------------------------------------------------------------------------------

export type MailThread = {
  readonly service: "gmail" | "outlook";
  readonly title: string;
  readonly url: string | null;
  /** The raw `From` header (Gmail only; the Outlook writer records no sender). */
  readonly from: string | null;
  readonly messages: number;
  readonly latestMs: number;
};

export type MailResult = {
  readonly threads: readonly MailThread[];
  /** Outlook rows whose `is_read` was never recorded: they cannot be classed as unread. */
  readonly predateReadTracking: number;
  readonly unreadable: number;
  readonly scanned: number;
  readonly capped: boolean;
};

type MailRow = {
  id: string;
  service: "gmail" | "outlook";
  title: string;
  url: string | null;
  modified_at: number;
  metadata: string | null;
};

type MailAcc = {
  gmail: Map<string, MailThread>;
  outlook: MailThread[];
  predate: number;
  unreadable: number;
};

function addGmail(acc: MailAcc, r: MailRow, meta: Meta): void {
  // lane-census: scope=email service=gmail
  const labels = meta["labelIds"];
  if (!Array.isArray(labels) || !labels.includes("UNREAD")) return;
  if (labels.includes("TRASH") || labels.includes("SPAM")) return;
  // lane-census: scope=email service=gmail
  const threadKey = strOf(meta["threadId"]) ?? r.id;
  // lane-census: scope=email service=gmail
  const from = strOf(meta["from"]);
  const prev = acc.gmail.get(threadKey);
  if (prev === undefined) {
    acc.gmail.set(threadKey, {
      service: "gmail",
      title: r.title,
      url: r.url,
      from,
      messages: 1,
      latestMs: r.modified_at,
    });
    return;
  }
  const newer = r.modified_at > prev.latestMs;
  acc.gmail.set(threadKey, {
    ...prev,
    messages: prev.messages + 1,
    ...(newer ? { title: r.title, url: r.url, from, latestMs: r.modified_at } : {}),
  });
}

function addOutlook(acc: MailAcc, r: MailRow, meta: Meta, sinceMs: number): void {
  // Only the inbox holds mail that waits: a row from Sent or Archive names its folder.
  // lane-census: scope=email service=outlook
  const folder = meta["folder"];
  if (folder !== undefined) return;
  // lane-census: scope=email service=outlook
  const isRead = meta["is_read"];
  if (typeof isRead !== "boolean") {
    acc.predate += 1;
    return;
  }
  if (isRead) return;
  // lane-census: scope=email service=outlook
  const received = strOf(meta["receivedDateTime"]);
  const receivedMs = received === null ? Number.NaN : Date.parse(received);
  if (!Number.isFinite(receivedMs) || receivedMs < sinceMs) return;
  acc.outlook.push({
    service: "outlook",
    title: r.title,
    url: r.url,
    from: null,
    messages: 1,
    latestMs: receivedMs,
  });
}

export function selectUnreadMail(db: Database, nowMs: number): MailResult {
  const sinceMs = nowMs - MAIL_WINDOW_MS;
  const rows = db
    .query(
      `SELECT id, service, title, url, modified_at, metadata FROM item
        WHERE type = 'email' AND service IN ('gmail','outlook') AND modified_at >= ?
          AND (service = 'outlook' OR instr(metadata, '"UNREAD"') > 0)
        ORDER BY modified_at DESC, id LIMIT ?`,
    )
    .all(sinceMs, MAIL_SCAN_CAP + 1) as MailRow[];
  const capped = rows.length > MAIL_SCAN_CAP;
  const scanned = capped ? rows.slice(0, MAIL_SCAN_CAP) : rows;
  const acc: MailAcc = { gmail: new Map(), outlook: [], predate: 0, unreadable: 0 };
  for (const r of scanned) {
    const meta = parseJsonObject(r.metadata);
    if (meta === null) acc.unreadable += 1;
    else if (r.service === "gmail") addGmail(acc, r, meta);
    else addOutlook(acc, r, meta, sinceMs);
  }
  const threads = [...acc.gmail.values(), ...acc.outlook].sort(
    (a, b) => b.latestMs - a.latestMs || codeUnitCompare(a.title, b.title),
  );
  return {
    threads,
    predateReadTracking: acc.predate,
    unreadable: acc.unreadable,
    scanned: scanned.length,
    capped,
  };
}
