// What the monday.com prompts show for each kind of column, from invented replies.
import { describe, expect, test } from "bun:test";
import {
  MONDAY_ASSIGN_READER,
  MONDAY_BOARD_READER,
  MONDAY_STATUS_READER,
  MONDAY_UPDATE_READER,
} from "./monday-readers.ts";

const reply = (value: unknown) => ({ content: [{ type: "text", text: JSON.stringify(value) }] });
const item = (column: Record<string, unknown>) =>
  reply({ name: "Item", state: "active", board: { id: "42", name: "Board" }, columns: [column] });

const shown = (column: Record<string, unknown>, picked: Record<string, unknown> = {}) =>
  MONDAY_UPDATE_READER.select(item(column), { columnId: column["id"], ...picked }, undefined);
const current = (column: Record<string, unknown>) => shown(column).at(-1)?.value;
const col = (type: string, over: Record<string, unknown> = {}) => ({
  id: "c",
  title: "Column",
  type,
  ...over,
});

describe("monday.com before-state readers", () => {
  test("text, and an empty one", () => {
    expect(current(col("text", { text: "note" }))).toBe("note");
    expect(current(col("long_text", { text: null }))).toBe("(empty)");
  });

  test("a date is the raw value, in UTC", () => {
    const date = (value: unknown) => current(col("date", { text: "local", value }));
    expect(date({ date: "2027-01-02", time: "22:00:00" })).toBe("2027-01-02 22:00:00 UTC");
    expect(date({ date: "2027-01-02" })).toBe("2027-01-02");
    expect(date(null)).toBe("(empty)");
  });

  test("a status: its label and id, none, or rolled up", () => {
    const status = (over: Record<string, unknown>) => current(col("status", over));
    expect(status({ label_id: 3, label: "Stuck" })).toBe("Stuck (label id 3)");
    expect(status({ label_id: 3 })).toBe("(empty) (label id 3)");
    expect(status({})).toBe("(empty)");
    expect(status({ text: "Mixed" })).toBe("Mixed");
    expect(status({ battery_value: [] })).toContain("rolled up");
  });

  test("a new status label the column does not have is said", () => {
    const column = col("status", { labels: [{ label_id: 1, label: "Done", deactivated: true }] });
    const fields = MONDAY_STATUS_READER.select(
      item(column),
      { columnId: "c", labelId: 1 },
      undefined,
    );
    expect(fields.at(-1)?.value).toContain("no such label");
  });

  test("people: nobody, and ids without names", () => {
    const people = (over: Record<string, unknown>) =>
      MONDAY_ASSIGN_READER.select(item(col("people", over)), { columnId: "c" }, undefined).at(-1)
        ?.value;
    expect(people({})).toBe("(nobody)");
    expect(people({ persons_and_teams: [{ id: 5, kind: "team" }] })).toBe("team 5");
  });

  test("the pin ignores the status labels and follows the cell and the item's state", () => {
    const pin = (column: Record<string, unknown>, state = "active") =>
      MONDAY_STATUS_READER.pin?.(
        reply({ name: "Item", state, board: { name: "B" }, columns: [column] }),
        { columnId: "c", labelId: 1 },
        undefined,
      );
    const label = { label_id: 1, label: "Done" };
    const held = col("status", { label_id: 1, label: "Done", labels: [label] });
    const more = { ...held, labels: [label, { label_id: 2, label: "Other" }] };
    expect(pin(more)).toBe(pin(held) as string);
    expect(pin({ ...held, label_id: 2 })).not.toBe(pin(held) as string);
    expect(pin(held, "archived")).not.toBe(pin(held) as string);
  });

  test("an item without the column is unreadable", () => {
    expect(() =>
      MONDAY_UPDATE_READER.select(item(col("text")), { columnId: "other" }, undefined),
    ).toThrow("no such column");
  });

  test("a create's group: by name, not given, or not on the board", () => {
    const board = reply({ id: "42", name: "Board", groups: [{ id: "g", title: "Group" }] });
    const group = (groupId?: string) =>
      MONDAY_BOARD_READER.select(board, groupId === undefined ? {} : { groupId }, undefined).at(-1)
        ?.value;
    expect(group("g")).toBe("Group");
    expect(group()).toContain("top group");
    expect(group("zz")).toBe("this board has no such group");
  });
});
