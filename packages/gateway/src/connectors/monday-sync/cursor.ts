/**
 * What a monday.com sync keeps between runs: the board list (a day), each board's mark, and the
 * place of an unfinished pass. The day's call count is NOT here (`sync --full` clears a cursor).
 */

import { decodeNimbusJsonCursorObject, encodeNimbusJsonCursor } from "../nimbus-json-cursor.ts";
import { asRecord, extractRecords } from "../unknown-record.ts";
import type { ColumnInfo, ColumnRole } from "./columns.ts";

const CURSOR_PREFIX = "nimbus-mnd1:";

export const BOARDS_PER_CALL = 25;
export const ITEMS_PER_BOARD = 25;
const NEXT_ITEMS = 100;
export const BOARDS_PER_PAGE = 100;

export type BoardInfo = {
  readonly id: string;
  readonly name: string;
  readonly multiLevel: boolean;
  readonly columns: readonly ColumnInfo[];
  /** The boards its subitems column names; the board list may not show them. */
  readonly subitemBoards?: readonly string[];
};

/** A board list that takes more than one run: published only when its last page is read. */
export type BoardListing = { page: number; limit: number; boards: BoardInfo[] };

/** A board whose changed items do not fit one page: monday's position in it, and since when. */
export type PartialBoard = {
  readonly cursor: string;
  readonly at: number;
  readonly newest: number;
  /** The oldest change read so far: where to go on when the position has expired. */
  readonly oldest?: number;
};

/** A board whose page position expired: read on from `before`, and marked `newest` at the end. */
export type Backfill = { readonly before: number; readonly newest: number };

export type MondayPass = {
  /** Where a board with no mark of its own is read back to. */
  readonly floor: number;
  queue: string[];
  partial: Record<string, PartialBoard>;
  backfill: Record<string, Backfill>;
};

export type BoardWithoutColumns = {
  readonly id: string;
  readonly name: string;
  readonly missing: readonly ColumnRole[];
};

/** What `connector.status` shows of the last run, so it needs no configuration of its own. */
export type MondayReport = {
  /** `[monday] daily_calls` as that run read it. */
  readonly dailyCalls?: number;
  readonly boardsWithoutColumns: readonly BoardWithoutColumns[];
};

export type MondayCursor = {
  /** `<user id>@<account address>`: another account's cursor is thrown away. */
  readonly account: string;
  boardsAt: number;
  boards: BoardInfo[];
  listing: BoardListing | null;
  /** Subitem boards found through their parents; the board list may not show them. */
  hidden: string[];
  marks: Record<string, number>;
  pass: MondayPass | null;
  /** Lowered when monday refuses a query as too complex. `next`: items of a following page. */
  size: { boards: number; items: number; next: number };
  report: MondayReport;
  mine: MondayMine;
};

/** The daily question "what is assigned to me". */
export type MondayMine = {
  /** The UTC day it was last asked to its end, whether or not the answer was usable. */
  readonly askedDay?: string;
  /** The last whole answer: the items it named, and when it was asked. */
  readonly answer?: { readonly externalIds: readonly string[]; readonly at: number };
};

export function freshCursor(account: string): MondayCursor {
  return {
    account,
    boardsAt: 0,
    boards: [],
    listing: null,
    hidden: [],
    marks: {},
    pass: null,
    size: { boards: BOARDS_PER_CALL, items: ITEMS_PER_BOARD, next: NEXT_ITEMS },
    report: { boardsWithoutColumns: [] },
    mine: {},
  };
}

export function encodeCursor(cursor: MondayCursor): string {
  return encodeNimbusJsonCursor(CURSOR_PREFIX, cursor);
}

const isString = (v: unknown): v is string => typeof v === "string";

function sizeOf(raw: unknown, max: number): number {
  return typeof raw === "number" && Number.isInteger(raw) && raw >= 1 && raw <= max ? raw : max;
}

function passOf(raw: unknown): MondayPass | null {
  const pass = asRecord(raw);
  const floor = pass?.["floor"];
  const queue = pass?.["queue"];
  if (typeof floor !== "number" || !Array.isArray(queue)) return null;
  return {
    floor,
    queue: queue.filter(isString),
    partial: (asRecord(pass?.["partial"]) ?? {}) as Record<string, PartialBoard>,
    backfill: (asRecord(pass?.["backfill"]) ?? {}) as Record<string, Backfill>,
  };
}

function listingOf(raw: unknown): BoardListing | null {
  const listing = asRecord(raw);
  const page = listing?.["page"];
  if (typeof page !== "number" || !Number.isInteger(page) || page < 1) return null;
  return {
    page,
    limit: sizeOf(listing?.["limit"], BOARDS_PER_PAGE),
    boards: extractRecords(listing, "boards") as unknown as BoardInfo[],
  };
}

function reportOf(raw: unknown): MondayReport {
  const report = asRecord(raw);
  const dailyCalls = report?.["dailyCalls"];
  return {
    ...(typeof dailyCalls === "number" ? { dailyCalls } : {}),
    boardsWithoutColumns: extractRecords(
      report,
      "boardsWithoutColumns",
    ) as unknown as BoardWithoutColumns[],
  };
}

function mineOf(raw: unknown): MondayMine {
  const mine = asRecord(raw);
  const askedDay = mine?.["askedDay"];
  const answer = asRecord(mine?.["answer"]);
  const at = answer?.["at"];
  const ids = answer?.["externalIds"];
  return {
    ...(typeof askedDay === "string" ? { askedDay } : {}),
    ...(typeof at === "number" && Array.isArray(ids)
      ? { answer: { at, externalIds: ids.filter(isString) } }
      : {}),
  };
}

/** The stored cursor, or `null` when there is none. The writer is this module alone. */
export function decodeCursor(raw: string | null): MondayCursor | null {
  const rec = decodeNimbusJsonCursorObject(raw, CURSOR_PREFIX);
  const account = rec?.["account"];
  if (rec === null || typeof account !== "string") return null;
  const hidden = rec["hidden"];
  const boardsAt = rec["boardsAt"];
  const size = asRecord(rec["size"]);
  return {
    account,
    boardsAt: typeof boardsAt === "number" ? boardsAt : 0,
    boards: extractRecords(rec, "boards") as unknown as BoardInfo[],
    listing: listingOf(rec["listing"]),
    hidden: Array.isArray(hidden) ? hidden.filter(isString) : [],
    marks: (asRecord(rec["marks"]) ?? {}) as Record<string, number>,
    pass: passOf(rec["pass"]),
    size: {
      boards: sizeOf(size?.["boards"], BOARDS_PER_CALL),
      items: sizeOf(size?.["items"], ITEMS_PER_BOARD),
      next: sizeOf(size?.["next"], NEXT_ITEMS),
    },
    report: reportOf(rec["report"]),
    mine: mineOf(rec["mine"]),
  };
}
