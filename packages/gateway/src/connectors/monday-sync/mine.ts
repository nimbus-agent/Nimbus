/**
 * The daily question "what is assigned to me". Its answer says which items are still there, and
 * brings in ones older than the sync reads. It replaces the last answer only when it is whole.
 */

import { utcDay } from "../../util/utc-text.ts";
import { asRecord, extractRecords, stringField } from "../unknown-record.ts";
import { MondayCursorExpired, MondayRefused, MondayTooComplex } from "./api.ts";
import type { BoardInfo, MondayCursor } from "./cursor.ts";
import { assigneeIds, type ItemBoard, upsertMondayItem } from "./item-row.ts";
import { askForLess, columnVariables, itemBoard, type PassRun } from "./pass.ts";
import { MINE_QUERY, MULTI_LEVEL_MINE_QUERY, NEXT_ITEMS_QUERY } from "./queries.ts";
import { CALLS_PER_RUN, CallsSpent } from "./session.ts";

/** Boards one call can cover: the rule names one owner column, the query one kind of board. */
type Group = { readonly multiLevel: boolean; readonly ownerId: string; boards: ItemBoard[] };

function groupsOf(run: PassRun): Group[] {
  const groups = new Map<string, Group>();
  for (const info of run.state.boards) {
    const board = itemBoard(run, info);
    const ownerId = board.choice.owner?.id;
    if (ownerId === undefined) continue;
    const key = `${String(info.multiLevel)}:${ownerId}`;
    const group = groups.get(key) ?? { multiLevel: info.multiLevel, ownerId, boards: [] };
    group.boards.push(board);
    groups.set(key, group);
  }
  return [...groups.values()];
}

/** The next page, asked for again with fewer items while monday finds it too complex. */
async function nextPage(run: PassRun, board: ItemBoard, cursor: string): Promise<unknown> {
  const { size } = run.state;
  for (;;) {
    const limit = Math.min(size.next, size.items * 4);
    try {
      const data = await run.session.call(NEXT_ITEMS_QUERY, {
        cursor,
        limit,
        ...columnVariables([board]),
      });
      return data["next_items_page"];
    } catch (err) {
      if (!(err instanceof MondayTooComplex) || limit === 1) throw err;
      size.next = Math.floor(limit / 2);
    }
  }
}

/** Indexes one board's page and keeps the ids that name this person, not only one of their teams. */
function takeMine(
  run: PassRun,
  board: ItemBoard,
  page: unknown,
  userId: string,
  ids: Set<string>,
): string | undefined {
  const record = asRecord(page) ?? {};
  const ownerId = board.choice.owner?.id ?? "";
  const now = run.session.now();
  run.ctx.writeBatch(() => {
    for (const item of extractRecords(record, "items")) {
      if (upsertMondayItem(run.ctx, item, board, now)) run.upserted += 1;
      const owner = extractRecords(item, "column_values").find((v) => v["id"] === ownerId);
      const id = stringField(item, "id");
      if (id !== undefined && assigneeIds(owner).includes(userId)) ids.add(id);
    }
  });
  const cursor = stringField(record, "cursor");
  return cursor === "" ? undefined : cursor;
}

async function askBoards(
  run: PassRun,
  group: Group,
  batch: readonly ItemBoard[],
  userId: string,
  ids: Set<string>,
): Promise<void> {
  const data = await run.session.call(group.multiLevel ? MULTI_LEVEL_MINE_QUERY : MINE_QUERY, {
    ids: batch.map((b) => b.id),
    boards: batch.length,
    limit: run.state.size.items,
    mine: {
      rules: [{ column_id: group.ownerId, compare_value: ["assigned_to_me"], operator: "any_of" }],
    },
    ...columnVariables(batch),
  });
  const pages = new Map(
    extractRecords(data, "boards").map((b) => [stringField(b, "id"), b["items_page"]] as const),
  );
  for (const board of batch) {
    let cursor = takeMine(run, board, pages.get(board.id), userId, ids);
    while (cursor !== undefined) {
      cursor = takeMine(run, board, await nextPage(run, board, cursor), userId, ids);
    }
  }
}

/** Every board is described, so an answer cannot miss a subitem board that was not looked up. */
function everyBoardDescribed(boards: readonly BoardInfo[], hidden: readonly string[]): boolean {
  const known = new Set(boards.map((b) => b.id));
  return hidden.every((id) => known.has(id));
}

/** Whether the board list was read to its end. */
const listed = (state: MondayCursor): boolean => state.boardsAt > 0 && state.listing === null;

/**
 * Asks once a UTC day, between passes. It is not started when this run cannot afford a call for
 * each group of boards; one cut short after that keeps the last answer and waits for tomorrow.
 */
export async function askAssignedToMe(run: PassRun, userId: string): Promise<void> {
  const { state, session } = run;
  const startedAt = session.now();
  const day = utcDay(startedAt);
  if (state.pass !== null) return;
  const groups = groupsOf(run);
  // Every board is known and none has an owner column: nothing is assigned, and nothing to ask.
  if (groups.length === 0 && listed(state) && everyBoardDescribed(state.boards, state.hidden)) {
    state.mine = { ...state.mine, answer: { externalIds: [], at: startedAt } };
    return;
  }
  if (state.mine.askedDay === day) return;
  if (Object.keys(state.marks).length === 0 || !everyBoardDescribed(state.boards, state.hidden)) {
    return;
  }
  const atLeast = groups.reduce((n, g) => n + Math.ceil(g.boards.length / state.size.boards), 0);
  if (
    atLeast === 0 ||
    atLeast > Math.min(CALLS_PER_RUN - session.calls, session.plan().remaining)
  ) {
    return;
  }
  const ids = new Set<string>();
  let batchSize = 1;
  try {
    for (const group of groups) {
      for (let at = 0; at < group.boards.length; at += state.size.boards) {
        const batch = group.boards.slice(at, at + state.size.boards);
        batchSize = batch.length;
        await askBoards(run, group, batch, userId, ids);
      }
    }
  } catch (err) {
    // Too complex: asked again next run, for less.
    if (err instanceof MondayTooComplex && askForLess(state, batchSize)) return;
    const cutShort =
      err instanceof CallsSpent ||
      err instanceof MondayRefused ||
      err instanceof MondayTooComplex ||
      err instanceof MondayCursorExpired;
    if (!cutShort) throw err;
    state.mine = { ...state.mine, askedDay: day };
    return;
  }
  state.mine = { askedDay: day, answer: { externalIds: [...ids], at: startedAt } };
}
