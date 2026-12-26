/** The account's boards, with the columns a sync may read on each. */

import { asRecord, extractRecords, stringField } from "../unknown-record.ts";
import { MondayTooComplex } from "./api.ts";
import { readableColumns } from "./columns.ts";
import type { BoardInfo } from "./cursor.ts";
import { BOARD_LIST_QUERY, BOARDS_BY_ID_QUERY } from "./queries.ts";
import type { MondaySession } from "./session.ts";

const PAGE = 100;
/** Kinds that hold no work items. */
const SKIPPED_TYPES: ReadonlySet<string> = new Set(["document", "custom_object"]);

export function boardsOf(data: Record<string, unknown>): { seen: number; boards: BoardInfo[] } {
  const rows = extractRecords(data, "boards");
  const boards = rows.flatMap<BoardInfo>((raw) => {
    const board = asRecord(raw) ?? {};
    const id = stringField(board, "id");
    if (id === undefined || SKIPPED_TYPES.has(stringField(board, "type") ?? "")) return [];
    return [
      {
        id,
        name: stringField(board, "name") ?? id,
        multiLevel: stringField(board, "hierarchy_type") === "multi_level",
        columns: readableColumns(board),
      },
    ];
  });
  return { seen: rows.length, boards };
}

/** Every active board. A page refused as too complex starts the list again with smaller pages. */
export async function listBoards(session: MondaySession): Promise<BoardInfo[]> {
  let limit = PAGE;
  let page = 1;
  let out: BoardInfo[] = [];
  for (;;) {
    let data: Record<string, unknown>;
    try {
      data = await session.call(BOARD_LIST_QUERY, { limit, page });
    } catch (err) {
      if (!(err instanceof MondayTooComplex) || limit === 1) throw err;
      limit = Math.floor(limit / 2);
      page = 1;
      out = [];
      continue;
    }
    const found = boardsOf(data);
    out = out.concat(found.boards);
    if (found.seen < limit) return out;
    page += 1;
  }
}

export async function boardsById(
  session: MondaySession,
  ids: readonly string[],
): Promise<BoardInfo[]> {
  return boardsOf(await session.call(BOARDS_BY_ID_QUERY, { ids, limit: ids.length })).boards;
}
