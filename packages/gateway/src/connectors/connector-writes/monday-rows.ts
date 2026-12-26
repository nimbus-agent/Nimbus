// The five monday.com writes. All are Wave 2, as Jira's and Linear's ticket writes are.
import {
  MONDAY_ASSIGN_READER,
  MONDAY_BOARD_READER,
  MONDAY_COMMENT_READER,
  MONDAY_STATUS_READER,
  MONDAY_UPDATE_READER,
} from "./monday-readers.ts";
import { type ConnectorWriteRow, row, textField, withBefore, withPreview } from "./types.ts";

export const MONDAY_ROWS: readonly ConnectorWriteRow[] = [
  withBefore(
    withPreview(row("monday_item_create", "monday.item.create", "mesh", 2), {
      target: "{boardId}",
      summary: "Create a monday.com item on board {boardId}",
      fields: [
        textField("name", "Name"),
        textField("groupId", "Group id", "(not set: the board's top group)"),
      ],
    }),
    MONDAY_BOARD_READER,
  ),
  withBefore(
    withPreview(row("monday_comment_add", "monday.comment.add", "mesh", 2), {
      target: "{itemId}",
      summary: "Comment on monday.com item {itemId}",
      fields: [textField("body", "Comment (monday.com reads it as HTML)")],
    }),
    MONDAY_COMMENT_READER,
  ),
  withBefore(
    withPreview(row("monday_item_update", "monday.item.update", "mesh", 2), {
      target: "{itemId}",
      summary: "Replace column {columnId} of monday.com item {itemId}",
      fields: [textField("value", "New value (an empty one empties the column)")],
    }),
    MONDAY_UPDATE_READER,
  ),
  withBefore(
    withPreview(row("monday_item_status_set", "monday.item.status", "mesh", 2), {
      target: "{itemId}",
      summary: "Set status column {columnId} of monday.com item {itemId}",
      fields: [textField("labelId", "New status label id")],
    }),
    MONDAY_STATUS_READER,
  ),
  // monday replaces everyone in a people column.
  withBefore(
    withPreview(row("monday_item_assign", "monday.item.assign", "mesh", 2), {
      target: "{itemId}",
      summary:
        "Replace who is assigned in column {columnId} of monday.com item {itemId} with exactly those below",
      fields: [
        textField("userIds", "Users assigned afterwards (monday.com user ids)"),
        textField("teamIds", "Teams assigned afterwards", "(not set: no team)"),
      ],
    }),
    MONDAY_ASSIGN_READER,
  ),
];
