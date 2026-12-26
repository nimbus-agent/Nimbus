/** Which of a board's own columns mean status, owner and due date. Pure. */

import type { MondayColumnOverride } from "../../config/monday-toml.ts";
import { asRecord, extractRecords, numberField, stringField } from "../unknown-record.ts";

export type StatusLabel = {
  readonly id: number;
  readonly title: string;
  readonly done: boolean;
};

export type ColumnInfo = {
  readonly id: string;
  readonly title: string;
  readonly type: string;
  /** Status columns only. */
  readonly labels?: readonly StatusLabel[];
};

/** The column types a sync reads at all. */
const READ_TYPES: ReadonlySet<string> = new Set([
  "status",
  "people",
  "date",
  "timeline",
  "long_text",
]);

function settingsOf(raw: unknown): unknown {
  if (typeof raw !== "string") return raw;
  try {
    return JSON.parse(raw) as unknown;
  } catch {
    return undefined;
  }
}

/** The boards a board's subitems column names: found without reading the board's items. */
export function subitemBoardIds(board: Record<string, unknown>): string[] {
  return extractRecords(board, "columns").flatMap((column) => {
    if (stringField(column, "type") !== "subtasks") return [];
    const settings = asRecord(settingsOf(column["settings"]));
    const ids = settings?.["boardIds"] ?? settings?.["board_ids"];
    return Array.isArray(ids) ? ids.map(String).filter((id) => /^\d+$/.test(id)) : [];
  });
}

function labelsOf(settings: unknown): StatusLabel[] {
  return extractRecords(settingsOf(settings), "labels").flatMap((label) => {
    const id = numberField(label, "id");
    if (id === undefined) return [];
    return [{ id, title: stringField(label, "label") ?? "", done: label["is_done"] === true }];
  });
}

/** The columns of a board reply that a sync may read; archived ones are left out. */
export function readableColumns(board: Record<string, unknown>): ColumnInfo[] {
  return extractRecords(board, "columns").flatMap<ColumnInfo>((raw) => {
    const column = asRecord(raw) ?? {};
    const id = stringField(column, "id");
    const type = stringField(column, "type");
    if (id === undefined || type === undefined || !READ_TYPES.has(type)) return [];
    if (column["archived"] === true) return [];
    const title = stringField(column, "title") ?? "";
    return [
      { id, title, type, ...(type === "status" ? { labels: labelsOf(column["settings"]) } : {}) },
    ];
  });
}

export type ColumnRole = "status" | "owner" | "due";

export type ColumnChoice = {
  readonly status?: ColumnInfo;
  readonly owner?: ColumnInfo;
  /** A date column, or a timeline column whose END is the due date. */
  readonly due?: ColumnInfo;
  readonly longText: readonly ColumnInfo[];
  /** Roles with no column that the owner did not turn off with `"none"`. */
  readonly missing: readonly ColumnRole[];
};

const OWNER_TITLES: ReadonlySet<string> = new Set(["owner", "assignee", "assigned to", "person"]);

const titled = (column: ColumnInfo): string => column.title.trim().toLowerCase();

function pickStatus(status: readonly ColumnInfo[]): ColumnInfo | undefined {
  return (
    status.find((c) => titled(c) === "status") ??
    status.find((c) => c.labels?.some((l) => l.done) === true) ??
    status[0]
  );
}

function pickOwner(people: readonly ColumnInfo[]): ColumnInfo | undefined {
  return (
    people.find((c) => OWNER_TITLES.has(titled(c))) ?? (people.length === 1 ? people[0] : undefined)
  );
}

/** A lone date column of another name is not taken: "Date added" as a due date would be false. */
function pickDue(
  dates: readonly ColumnInfo[],
  timelines: readonly ColumnInfo[],
): ColumnInfo | undefined {
  return (
    dates.find((c) => /\b(due|deadline)/.test(titled(c))) ??
    (timelines.length === 1 ? timelines[0] : undefined)
  );
}

export function chooseColumns(
  columns: readonly ColumnInfo[],
  override: MondayColumnOverride = {},
): ColumnChoice {
  const of = (...types: string[]): ColumnInfo[] => columns.filter((c) => types.includes(c.type));
  const missing: ColumnRole[] = [];
  const role = (
    name: ColumnRole,
    types: string[],
    auto: () => ColumnInfo | undefined,
  ): ColumnInfo | undefined => {
    const set = override[name];
    if (set === "none") return undefined;
    const found = set === undefined ? auto() : of(...types).find((c) => c.id === set);
    if (found === undefined) missing.push(name);
    return found;
  };
  const status = role("status", ["status"], () => pickStatus(of("status")));
  const owner = role("owner", ["people"], () => pickOwner(of("people")));
  const due = role("due", ["date", "timeline"], () => pickDue(of("date"), of("timeline")));
  return {
    ...(status === undefined ? {} : { status }),
    ...(owner === undefined ? {} : { owner }),
    ...(due === undefined ? {} : { due }),
    longText: of("long_text"),
    missing,
  };
}

/** The column ids one board's items are asked for. */
export function chosenColumnIds(choice: ColumnChoice): string[] {
  return [choice.status, choice.owner, choice.due, ...choice.longText].flatMap((c) =>
    c === undefined ? [] : [c.id],
  );
}
