// What a monday.com write's prompt shows of the item or board as it is now, and, for the three
// writes that replace a column's value, what the write must still find after the owner's answer.

import { isPlainObject } from "../../util/json-object.ts";
import { arrayAt, beforeReplyJson, requiredStringAt, stringAt } from "./before-select.ts";
import type { BeforeStateField, BeforeStateReader } from "./types.ts";

type Picked = Readonly<Record<string, unknown>>;
type Column = Readonly<Record<string, unknown>>;

const EMPTY = "(empty)";

const named = (name: string, id: string | undefined): string =>
  id === undefined ? name : `${name} (${id})`;

function itemFields(item: unknown): BeforeStateField[] {
  return [
    { label: "Item", value: requiredStringAt(item, ["name"]) },
    {
      label: "Board",
      value: named(requiredStringAt(item, ["board", "name"]), stringAt(item, ["board", "id"])),
    },
  ];
}

/** The column a write is about; `name` is written like one but is not among the columns. */
function columnOf(item: unknown, columnId: unknown): Column | undefined {
  if (columnId === "name") {
    return { id: "name", title: "Name", type: "name", text: stringAt(item, ["name"]) };
  }
  return (arrayAt(item, ["columns"]) ?? []).filter(isPlainObject).find((c) => c["id"] === columnId);
}

function statusNow(column: Column): string {
  if (arrayAt(column, ["battery_value"]) !== undefined) {
    return "rolled up from subitems (monday.com does not write a rolled-up cell)";
  }
  const id = stringAt(column, ["label_id"]);
  const label = stringAt(column, ["label"]) ?? stringAt(column, ["text"]) ?? "";
  if (id === undefined) return label === "" ? EMPTY : label;
  return `${label === "" ? EMPTY : label} (label id ${id})`;
}

function peopleNow(column: Column): string {
  const ids = (arrayAt(column, ["persons_and_teams"]) ?? []).map(
    (e) => `${stringAt(e, ["kind"]) ?? "?"} ${stringAt(e, ["id"]) ?? "?"}`,
  );
  if (ids.length === 0) return "(nobody)";
  const names = stringAt(column, ["text"]) ?? "";
  return names === "" ? ids.join(", ") : `${names} (${ids.join(", ")})`;
}

/** monday gives `date` and `time` fields in the user's time zone; the raw value is UTC. */
function dateNow(column: Column): string {
  const date = stringAt(column, ["value", "date"]);
  if (date === undefined || date === "") return EMPTY;
  const time = stringAt(column, ["value", "time"]);
  return time === undefined || time === "" ? date : `${date} ${time} UTC`;
}

function holding(column: Column): string {
  switch (column["type"]) {
    case "status":
      return statusNow(column);
    case "people":
      return peopleNow(column);
    case "date":
      return dateNow(column);
    default: {
      const text = stringAt(column, ["text"]) ?? "";
      return text === "" ? EMPTY : text;
    }
  }
}

function newStatus(column: Column, labelId: unknown): string {
  const found = (arrayAt(column, ["labels"]) ?? [])
    .filter(isPlainObject)
    .find((l) => l["label_id"] === labelId && l["deactivated"] !== true);
  return found === undefined
    ? "this column has no such label, so monday.com will refuse it"
    : (stringAt(found, ["label"]) ?? EMPTY);
}

function columnFields(
  item: unknown,
  picked: Picked,
  valueLabel: string,
): { readonly column: Column; readonly fields: BeforeStateField[] } {
  const column = columnOf(item, picked["columnId"]);
  if (column === undefined) throw new TypeError("before reply: the item has no such column");
  return {
    column,
    fields: [
      ...itemFields(item),
      {
        label: "Column",
        value: named(requiredStringAt(column, ["title"]), stringAt(column, ["id"])),
      },
      { label: valueLabel, value: holding(column) },
    ],
  };
}

/** A column write's reader: its prompt fields, and the state the write must still find. */
function columnReader(
  valueLabel: string,
  extraArgKeys: readonly string[],
  extra: (column: Column, picked: Picked) => readonly BeforeStateField[],
): BeforeStateReader {
  const read = (reply: unknown, picked: Picked) => {
    const item = beforeReplyJson(reply);
    const { column, fields } = columnFields(item, picked, valueLabel);
    return { item, column, fields: [...fields, ...extra(column, picked)] };
  };
  return {
    tool: "monday_item_get",
    argKeys: ["itemId", "columnId", ...extraArgKeys],
    args: (input) => ({ itemId: input["itemId"] }),
    select: (reply, picked) => read(reply, picked).fields,
    pin: (reply, picked) => {
      const { item, column, fields } = read(reply, picked);
      // A status column's label list is not what the cell holds; the chosen label is in `fields`.
      const { labels: _labels, ...cell } = column;
      return JSON.stringify([stringAt(item, ["state"]) ?? null, fields, cell]);
    },
  };
}

export const MONDAY_UPDATE_READER = columnReader("Current value", [], () => []);

export const MONDAY_STATUS_READER = columnReader(
  "Current status",
  ["labelId"],
  (column, picked) => [{ label: "New status", value: newStatus(column, picked["labelId"]) }],
);

export const MONDAY_ASSIGN_READER = columnReader("Assigned now (all replaced)", [], () => []);

/** A comment changes no column, so there is nothing to find again. */
export const MONDAY_COMMENT_READER: BeforeStateReader = {
  tool: "monday_item_get",
  argKeys: ["itemId"],
  args: (input) => ({ itemId: input["itemId"] }),
  select: (reply) => itemFields(beforeReplyJson(reply)),
};

function groupOf(board: unknown, groupId: unknown): string {
  if (groupId === undefined || groupId === null) return "(not given: the board's top group)";
  const found = (arrayAt(board, ["groups"]) ?? [])
    .filter(isPlainObject)
    .find((g) => g["id"] === groupId);
  return found === undefined
    ? "this board has no such group"
    : (stringAt(found, ["title"]) ?? EMPTY);
}

/** For a create there is no item yet: the board and the group, by name. */
export const MONDAY_BOARD_READER: BeforeStateReader = {
  tool: "monday_board_get",
  argKeys: ["boardId", "groupId"],
  args: (input) => ({ boardId: input["boardId"] }),
  select: (reply, picked) => {
    const board = beforeReplyJson(reply);
    return [
      {
        label: "Board",
        value: named(requiredStringAt(board, ["name"]), stringAt(board, ["id"])),
      },
      { label: "Group", value: groupOf(board, picked["groupId"]) },
    ];
  },
};
