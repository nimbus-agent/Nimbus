/**
 * One pass over the boards: each call covers up to 25 of them, newest change first, read until
 * older than that board's own mark. A board's mark moves only when its pages are done, so a pass
 * that stops half way loses nothing.
 */

import type { NimbusMondayToml } from "../../config/monday-toml.ts";
import type { SyncContext } from "../../sync/types.ts";
import { msFromIso } from "../ticket-depth.ts";
import { asRecord, extractRecords, stringField } from "../unknown-record.ts";
import { MondayCursorExpired, MondayRefused, MondayTooComplex } from "./api.ts";
import { boardsById } from "./boards.ts";
import { chooseColumns, chosenColumnIds } from "./columns.ts";
import { BOARDS_PER_CALL, type BoardInfo, type MondayCursor, type MondayPass } from "./cursor.ts";
import { type ItemBoard, upsertMondayItem } from "./item-row.ts";
import {
  ITEMS_QUERY,
  MULTI_LEVEL_ITEMS_QUERY,
  MULTI_LEVEL_RESUME_QUERY,
  NEXT_ITEMS_QUERY,
  RESUME_QUERY,
} from "./queries.ts";
import type { MondaySession } from "./session.ts";

/** Items can change while a page is read, so a mark is re-read this far back. */
const OVERLAP_MS = 2 * 60 * 1000;
/** monday keeps a page position for 60 minutes; an older one is not tried. */
const PAGE_POSITION_MAX_MS = 55 * 60 * 1000;
const DAY_MS = 86_400_000;

export type PassRun = {
  readonly ctx: SyncContext;
  readonly session: MondaySession;
  readonly state: MondayCursor;
  readonly config: NimbusMondayToml;
  upserted: number;
};

export function itemBoard(run: PassRun, board: BoardInfo): ItemBoard {
  return {
    id: board.id,
    name: board.name,
    choice: chooseColumns(board.columns, run.config.boards.get(board.id)),
  };
}

export function columnVariables(boards: readonly ItemBoard[]): Record<string, unknown> {
  const columnIds = [...new Set(boards.flatMap((b) => chosenColumnIds(b.choice)))];
  return { columnIds, withColumns: columnIds.length > 0 };
}

/** Takes a board out of the pass. */
function finish(pass: MondayPass, boardId: string): void {
  pass.queue = pass.queue.filter((id) => id !== boardId);
  delete pass.partial[boardId];
  delete pass.backfill[boardId];
}

/** Remembers a subitem board the list does not show, and queues it in the pass under way. */
export function addHiddenBoard(state: MondayCursor, id: string): void {
  if (state.hidden.includes(id) || state.boards.some((b) => b.id === id)) return;
  state.hidden.push(id);
  state.pass?.queue.push(id);
}

/** The subitem boards these items name: for a board whose subitems column does not name them. */
function addNamedBoards(state: MondayCursor, items: readonly unknown[]): void {
  for (const item of items) {
    for (const sub of extractRecords(item, "subitems")) {
      const id = stringField(asRecord(sub["board"]) ?? {}, "id");
      if (id !== undefined) addHiddenBoard(state, id);
    }
  }
}

/**
 * Drops a page position monday no longer honours. What was read stays read: the board goes on from
 * the oldest change reached, and its mark still becomes the newest one of the first page.
 */
function dropPosition(pass: MondayPass, boardId: string): void {
  const partial = pass.partial[boardId];
  delete pass.partial[boardId];
  if (partial?.oldest === undefined) return;
  pass.backfill[boardId] = { before: partial.oldest, newest: partial.newest };
}

/** The items changed up to the end of `before`'s day, newest first (monday compares whole days). */
function resumeParams(before: number): Record<string, unknown> {
  // One day more, since the account's day need not be the UTC day.
  const day = new Date(before + DAY_MS).toISOString().slice(0, 10);
  return {
    order_by: [{ column_id: "__last_updated__", direction: "desc" }],
    rules: [
      {
        column_id: "__last_updated__",
        compare_value: ["EXACT", day],
        operator: "lower_than_or_equal",
      },
    ],
  };
}

/** Indexes one board's page, and either moves the board's mark or keeps the place. */
function takePage(run: PassRun, pass: MondayPass, board: ItemBoard, page: unknown): void {
  const record = asRecord(page) ?? {};
  const items = extractRecords(record, "items");
  const mark = run.state.marks[board.id];
  const floor = mark === undefined ? pass.floor : mark - OVERLAP_MS;
  const now = run.session.now();
  const before = pass.partial[board.id] ?? pass.backfill[board.id];
  let newest = before?.newest ?? 0;
  let oldest = pass.partial[board.id]?.oldest ?? pass.backfill[board.id]?.before;
  let reachedOld = false;
  const fresh: Record<string, unknown>[] = [];
  for (const item of items) {
    const updated = msFromIso(stringField(item, "updated_at"));
    if (updated !== undefined && updated < floor) {
      reachedOld = true;
      continue;
    }
    newest = Math.max(newest, updated ?? 0);
    if (updated !== undefined) oldest = Math.min(oldest ?? updated, updated);
    fresh.push(item);
  }
  run.ctx.writeBatch(() => {
    for (const item of fresh) {
      if (upsertMondayItem(run.ctx, item, board, now)) run.upserted += 1;
    }
  });
  // Every item of the page names its subitem board, changed or not.
  addNamedBoards(run.state, items);
  const cursor = stringField(record, "cursor");
  if (reachedOld || cursor === undefined || cursor === "") {
    run.state.marks[board.id] = Math.max(newest, mark ?? pass.floor);
    finish(pass, board.id);
    return;
  }
  delete pass.backfill[board.id];
  pass.partial[board.id] = { cursor, at: now, newest, ...(oldest === undefined ? {} : { oldest }) };
}

/** Halves what one call asks for. False when it cannot ask for less. */
export function askForLess(state: MondayCursor, boardsAsked: number): boolean {
  if (boardsAsked > 1) {
    state.size.boards = Math.floor(boardsAsked / 2);
    return true;
  }
  if (state.size.items > 1) {
    state.size.boards = 1;
    state.size.items = Math.floor(state.size.items / 2);
    return true;
  }
  return false;
}

async function readNextPage(run: PassRun, pass: MondayPass, board: ItemBoard): Promise<void> {
  const partial = pass.partial[board.id];
  if (partial === undefined) return;
  if (run.session.now() - partial.at > PAGE_POSITION_MAX_MS) {
    dropPosition(pass, board.id);
    return;
  }
  const limit = Math.min(run.state.size.next, run.state.size.items * 4);
  try {
    const data = await run.session.call(NEXT_ITEMS_QUERY, {
      cursor: partial.cursor,
      limit,
      ...columnVariables([board]),
    });
    takePage(run, pass, board, data["next_items_page"]);
  } catch (err) {
    if (err instanceof MondayCursorExpired) dropPosition(pass, board.id);
    else if (err instanceof MondayTooComplex && limit > 1) {
      run.state.size.next = Math.floor(limit / 2);
    } else throw err;
  }
}

/** The first page of a board that goes on from an earlier run's place. */
async function readResumedPage(
  run: PassRun,
  pass: MondayPass,
  info: BoardInfo,
  before: number,
): Promise<void> {
  const board = itemBoard(run, info);
  let data: Record<string, unknown>;
  try {
    data = await run.session.call(info.multiLevel ? MULTI_LEVEL_RESUME_QUERY : RESUME_QUERY, {
      ids: [info.id],
      boards: 1,
      limit: run.state.size.items,
      ...columnVariables([board]),
      resume: resumeParams(before),
    });
  } catch (err) {
    if (err instanceof MondayTooComplex && askForLess(run.state, 1)) return;
    // monday answered but would not take the rule: the board is read from its newest item.
    if (!(err instanceof MondayRefused) || err.status >= 400) throw err;
    delete pass.backfill[info.id];
    return;
  }
  const page = extractRecords(data, "boards")[0]?.["items_page"];
  if (page === undefined) finish(pass, info.id);
  else takePage(run, pass, board, page);
}

async function readFirstPages(
  run: PassRun,
  pass: MondayPass,
  batch: readonly BoardInfo[],
  multiLevel: boolean,
): Promise<void> {
  const boards = batch.map((b) => itemBoard(run, b));
  let data: Record<string, unknown>;
  try {
    data = await run.session.call(multiLevel ? MULTI_LEVEL_ITEMS_QUERY : ITEMS_QUERY, {
      ids: batch.map((b) => b.id),
      boards: batch.length,
      limit: run.state.size.items,
      ...columnVariables(boards),
    });
  } catch (err) {
    if (err instanceof MondayTooComplex && askForLess(run.state, batch.length)) return;
    throw err;
  }
  const replies = new Map(
    extractRecords(data, "boards").map((b) => [stringField(b, "id"), b["items_page"]] as const),
  );
  for (const board of boards) {
    const page = replies.get(board.id);
    // A board monday no longer shows: nothing to read, and nothing to wait for.
    if (page === undefined) finish(pass, board.id);
    else takePage(run, pass, board, page);
  }
}

/** Reads the columns of queued boards the list did not hold; one that is not shown is dropped. */
async function describeBoards(
  run: PassRun,
  pass: MondayPass,
  ids: readonly string[],
): Promise<void> {
  const found = await boardsById(run.session, ids);
  run.state.boards.push(...found);
  for (const id of ids) {
    if (found.some((b) => b.id === id)) continue;
    run.state.hidden = run.state.hidden.filter((h) => h !== id);
    finish(pass, id);
  }
}

/** Works through the queue until it is empty. `CallsSpent` leaves the pass where it is. */
export async function runPass(run: PassRun, pass: MondayPass): Promise<void> {
  while (pass.queue.length > 0) {
    const known = new Map(run.state.boards.map((b) => [b.id, b]));
    const unknown = pass.queue.filter((id) => !known.has(id)).slice(0, BOARDS_PER_CALL);
    if (unknown.length > 0) {
      await describeBoards(run, pass, unknown);
      continue;
    }
    // A half-read board goes first: its page position does not last.
    const half = pass.queue.find((id) => pass.partial[id] !== undefined);
    const halfBoard = half === undefined ? undefined : known.get(half);
    if (halfBoard !== undefined) {
      await readNextPage(run, pass, itemBoard(run, halfBoard));
      continue;
    }
    const queued = pass.queue.flatMap((id) => known.get(id) ?? []);
    const resumed = queued.find((b) => pass.backfill[b.id] !== undefined);
    const place = resumed === undefined ? undefined : pass.backfill[resumed.id];
    if (resumed !== undefined && place !== undefined) {
      await readResumedPage(run, pass, resumed, place.before);
      continue;
    }
    const multiLevel = queued[0]?.multiLevel === true;
    const batch = queued.filter((b) => b.multiLevel === multiLevel).slice(0, run.state.size.boards);
    await readFirstPages(run, pass, batch, multiLevel);
  }
}
