/** How one monday.com item becomes an indexed row. */

import type { PersonSyncHints } from "../../people/person-types.ts";
import type { SyncContext } from "../../sync/types.ts";
import { workItemMetadata } from "../../trackers/work-item.ts";
import { msFromIso, type TicketStatusCategory } from "../ticket-depth.ts";
import { asRecord, extractRecords, numberField, stringField } from "../unknown-record.ts";
import type { ColumnChoice, ColumnInfo } from "./columns.ts";

// Declared here: the index-lane census resolves a service name within one file only.
const SERVICE_ID = "monday";

const NOT_STARTED = /^(not started|to ?do|backlog|new)$/i;

export type ItemBoard = {
  readonly id: string;
  readonly name: string;
  readonly choice: ColumnChoice;
};

type StatusFields = {
  readonly category: TicketStatusCategory;
  readonly title?: string;
  readonly labelId?: string;
  readonly resolvedAtMs?: number;
};

function categoryOf(done: boolean, title: string): TicketStatusCategory {
  if (done) return "done";
  return title === "" || NOT_STARTED.test(title.trim()) ? "todo" : "in_progress";
}

/** A multi-level board's rolled-up status: how many of its children sit on each label. */
function rollupStatus(battery: readonly unknown[], column: ColumnInfo): StatusFields {
  const keys = battery.flatMap((raw) => {
    const entry = asRecord(raw) ?? {};
    return (numberField(entry, "count") ?? 0) > 0 ? [Number(entry["key"])] : [];
  });
  const labels = keys.map((k) => column.labels?.find((l) => l.id === k));
  if (keys.length === 0) return { category: "todo" };
  const only = labels.length === 1 ? labels[0] : undefined;
  let category: TicketStatusCategory = "in_progress";
  if (labels.every((l) => l?.done === true)) category = "done";
  else if (labels.every((l) => l !== undefined && NOT_STARTED.test(l.title.trim()))) {
    category = "todo";
  }
  return {
    category,
    ...(only === undefined ? {} : { title: only.title, labelId: String(only.id) }),
  };
}

function rawValue(value: Record<string, unknown> | undefined): Record<string, unknown> {
  const raw = value?.["value"];
  if (typeof raw !== "string") return asRecord(raw) ?? {};
  try {
    return asRecord(JSON.parse(raw) as unknown) ?? {};
  } catch {
    return {};
  }
}

function statusFields(
  value: Record<string, unknown> | undefined,
  column: ColumnInfo | undefined,
): StatusFields {
  // No status column: nothing is claimed about the item.
  if (column === undefined) return { category: "unknown" };
  const battery = value?.["battery_value"];
  if (Array.isArray(battery)) return rollupStatus(battery, column);
  const title = (value === undefined ? undefined : stringField(value, "label")) ?? "";
  const done = value?.["is_done"] === true;
  const labelId = value === undefined ? undefined : numberField(value, "label_id");
  const hasValue = title !== "" || done;
  const changed =
    stringField(rawValue(value), "changed_at") ??
    (value === undefined ? undefined : stringField(value, "updated_at"));
  const resolvedAtMs = done ? msFromIso(changed) : undefined;
  return {
    category: categoryOf(done, title),
    ...(title === "" ? {} : { title }),
    ...(hasValue && labelId !== undefined ? { labelId: String(labelId) } : {}),
    ...(resolvedAtMs === undefined ? {} : { resolvedAtMs }),
  };
}

type Due = { readonly atMs: number; readonly kind: "date" | "instant" };

const DAY = /^\d{4}-\d{2}-\d{2}$/;
const CLOCK = /^\d{2}:\d{2}:\d{2}$/;

/**
 * Read from the raw `value`, which is UTC: the typed `date` and `time` fields are in the API
 * user's time zone. A date with a time is a moment, one without names a day.
 */
function dueOf(
  value: Record<string, unknown> | undefined,
  column: ColumnInfo | undefined,
): Due | undefined {
  if (column === undefined) return undefined;
  const raw = rawValue(value);
  const day = stringField(raw, column.type === "timeline" ? "to" : "date");
  if (day === undefined || !DAY.test(day)) return undefined;
  const time = column.type === "date" ? stringField(raw, "time") : undefined;
  const timed = time !== undefined && CLOCK.test(time);
  const atMs = msFromIso(timed ? `${day}T${time}Z` : day);
  return atMs === undefined ? undefined : { atMs, kind: timed ? "instant" : "date" };
}

/** The people, not the teams, in the owner column. */
export function assigneeIds(value: Record<string, unknown> | undefined): string[] {
  return extractRecords(value, "persons_and_teams").flatMap((entry) => {
    const id = entry["id"];
    const person = entry["kind"] === "person" && (typeof id === "string" || typeof id === "number");
    return person ? [String(id)] : [];
  });
}

function authorOf(
  ctx: Pick<SyncContext, "resolvePerson">,
  item: Record<string, unknown>,
): string | null {
  const creator = asRecord(item["creator"]);
  if (creator === undefined) return null;
  const id = stringField(creator, "id");
  const email = stringField(creator, "email");
  const name = stringField(creator, "name");
  const hints: PersonSyncHints = {};
  if (id !== undefined && id !== "") hints.mondayUserId = id;
  if (email !== undefined && email !== "") hints.canonicalEmail = email;
  // A hidden name stays unknown, so that no id replaces a name already known (B185).
  if (name !== undefined && name !== "") hints.displayName = name;
  return ctx.resolvePerson(hints);
}

/** Long text columns, then the latest comments. No other column's content is stored. */
function bodyOf(
  values: ReadonlyMap<string, Record<string, unknown>>,
  board: ItemBoard,
  item: Record<string, unknown>,
): string {
  const long = board.choice.longText.map((c) => stringField(values.get(c.id) ?? {}, "text"));
  const comments = extractRecords(item, "updates")
    .slice(0, 5)
    .map((u) => stringField(u, "text_body"));
  return [...long, ...comments].filter((t) => t !== undefined && t.trim() !== "").join("\n\n");
}

/** Writes one item; false when the reply lacks what a row needs. */
export function upsertMondayItem(
  ctx: Pick<SyncContext, "resolvePerson" | "upsertItem">,
  item: Record<string, unknown>,
  board: ItemBoard,
  syncTime: number,
): boolean {
  const id = stringField(item, "id");
  const name = stringField(item, "name");
  if (id === undefined || name === undefined) return false;
  const values = new Map(
    extractRecords(item, "column_values").flatMap((v) => {
      const columnId = stringField(v, "id");
      return columnId === undefined ? [] : [[columnId, v] as const];
    }),
  );
  const { choice } = board;
  const status = statusFields(values.get(choice.status?.id ?? ""), choice.status);
  const due = dueOf(values.get(choice.due?.id ?? ""), choice.due);
  const parent = stringField(asRecord(item["parent_item"]) ?? {}, "id");
  const group = stringField(asRecord(item["group"]) ?? {}, "title");
  const url = stringField(item, "url") ?? null;
  const updated = msFromIso(stringField(item, "updated_at"));
  ctx.upsertItem({
    service: SERVICE_ID,
    type: "issue",
    externalId: id,
    title: name.length > 512 ? name.slice(0, 512) : name,
    body: bodyOf(values, board, item),
    url,
    canonicalUrl: url,
    modifiedAt: updated ?? syncTime,
    authorId: authorOf(ctx, item),
    metadata: {
      board_id: board.id,
      board_name: board.name,
      ...(group === undefined ? {} : { group }),
      ...(choice.status === undefined ? {} : { status_column: choice.status.title }),
      ...(choice.due === undefined ? {} : { due_column: choice.due.title }),
      ...workItemMetadata({
        statusCategory: status.category,
        status: status.title,
        statusCategoryRaw: status.labelId,
        createdAtMs: msFromIso(stringField(item, "created_at")),
        resolvedAtMs: status.resolvedAtMs,
        dueAtMs: due?.atMs,
        dueKind: due?.kind,
        parentKey: parent,
        // A board without an owner column says nothing about who has the item.
        assigneeIds:
          choice.owner === undefined ? undefined : assigneeIds(values.get(choice.owner.id)),
      }),
    },
    pinned: false,
    syncedAt: syncTime,
  });
  return true;
}
