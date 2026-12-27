/** The account's boards, with the columns a sync may read on each. */

import { asRecord, extractRecords, stringField } from "../unknown-record.ts";
import { MondayTooComplex } from "./api.ts";
import { readableColumns, subitemBoardIds } from "./columns.ts";
import { BOARDS_PER_PAGE, type BoardInfo, type MondayCursor } from "./cursor.ts";
import { BOARD_LIST_QUERY, BOARDS_BY_ID_QUERY } from "./queries.ts";
import type { MondaySession } from "./session.ts";

/** Kinds that hold no work items. */
const SKIPPED_TYPES: ReadonlySet<string> = new Set(["document", "custom_object"]);

export function boardsOf(data: Record<string, unknown>): { seen: number; boards: BoardInfo[] } {
  const rows = extractRecords(data, "boards");
  const boards = rows.flatMap<BoardInfo>((raw) => {
    const board = asRecord(raw) ?? {};
    const id = stringField(board, "id");
    if (id === undefined || SKIPPED_TYPES.has(stringField(board, "type") ?? "")) return [];
    const subitemBoards = subitemBoardIds(board);
    return [
      {
        ...(subitemBoards.length === 0 ? {} : { subitemBoards }),
        id,
        name: stringField(board, "name") ?? id,
        multiLevel: stringField(board, "hierarchy_type") === "multi_level",
        columns: readableColumns(board),
      },
    ];
  });
  return { seen: rows.length, boards };
}

/**
 * Every active board. The pages read are kept in `state.listing`, so a list longer than one run's
 * calls goes on in the next run. A page refused as too complex starts it again with smaller pages.
 */
export async function listBoards(
  session: MondaySession,
  state: MondayCursor,
): Promise<BoardInfo[]> {
  for (;;) {
    state.listing ??= { page: 1, limit: BOARDS_PER_PAGE, boards: [] };
    const { page, limit, boards } = state.listing;
    let data: Record<string, unknown>;
    try {
      data = await session.call(BOARD_LIST_QUERY, { limit, page });
    } catch (err) {
      if (!(err instanceof MondayTooComplex) || limit === 1) throw err;
      state.listing = { page: 1, limit: Math.floor(limit / 2), boards: [] };
      continue;
    }
    const found = boardsOf(data);
    boards.push(...found.boards);
    state.listing.page += 1;
    if (found.seen < limit) {
      state.listing = null;
      // A board that moved to a later page between two calls is listed once.
      return [...new Map(boards.map((b) => [b.id, b])).values()];
    }
  }
}

export async function boardsById(
  session: MondaySession,
  ids: readonly string[],
): Promise<BoardInfo[]> {
  return boardsOf(await session.call(BOARDS_BY_ID_QUERY, { ids, limit: ids.length })).boards;
}
