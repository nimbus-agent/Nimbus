/** An invented monday.com account behind an injected fetch, for the sync's tests. */

import type { Database } from "bun:sqlite";
import type { NimbusMondayToml } from "../../config/monday-toml.ts";
import type { SyncContext, SyncResult } from "../../sync/types.ts";
import {
  createMemoryIndexDb,
  createStubVault,
  syncTestContext,
} from "../connector-sync-test-helpers.ts";
import { createMondaySyncable, type MondayFetch } from "../monday-sync.ts";

export const TOKEN = "invented-token";
export const DAY_START = Date.UTC(2026, 11, 1);
export const HOUR = 3_600_000;

export type FakeItem = {
  id: string;
  name: string;
  updatedAt: number;
  values?: Record<string, unknown>[];
  subitems?: { id: string; board: string }[];
  parent?: string;
  updates?: string[];
};

export type FakeBoard = {
  id: string;
  name: string;
  multiLevel?: boolean;
  type?: string;
  /** Not in the board list, as a subitem board may be. */
  hidden?: boolean;
  columns?: Record<string, unknown>[];
  items: FakeItem[];
};

export type Call = { readonly query: string; readonly variables: Record<string, unknown> };

export const STATUS_COLUMN = {
  id: "status",
  title: "Status",
  type: "status",
  settings: {
    labels: [
      { id: 0, label: "Working on it" },
      { id: 1, label: "Done", is_done: true },
      { id: 5, label: "Not Started" },
    ],
  },
};
export const OWNER_COLUMN = { id: "person", title: "Owner", type: "people" };
export const DUE_COLUMN = { id: "date4", title: "Due date", type: "date" };

export function item(id: string, updatedAt: number, extra: Partial<FakeItem> = {}): FakeItem {
  return { id, name: `Item ${id}`, updatedAt, ...extra };
}

export function board(id: string, items: FakeItem[], extra: Partial<FakeBoard> = {}): FakeBoard {
  return {
    id,
    name: `Board ${id}`,
    columns: [STATUS_COLUMN, OWNER_COLUMN, DUE_COLUMN],
    items,
    ...extra,
  };
}

/** The last day a `__last_updated__` rule lets through; monday compares whole days. */
function lastDay(variables: Record<string, unknown>): string {
  const resume = variables["resume"] as { rules: { compare_value: string[] }[] } | undefined;
  return resume?.rules[0]?.compare_value[1] ?? "9999";
}

export class FakeMonday {
  readonly calls: Call[] = [];
  total: number | null = 1000;
  consumption = 0;
  /** More boards than this in one items call is refused as too complex. */
  maxBoards = 25;
  /** Answered instead of the next call. */
  readonly failures: { status?: number; body: unknown }[] = [];

  constructor(public boards: FakeBoard[] = []) {}

  readonly fetch: MondayFetch = async (_url, init) => {
    const call = JSON.parse(String(init?.body)) as Call;
    this.calls.push(call);
    this.consumption += 1;
    const failure = this.failures.shift();
    if (failure !== undefined) {
      return Response.json(failure.body as object, { status: failure.status ?? 200 });
    }
    return Response.json(this.answer(call));
  };

  private answer({ query, variables }: Call): object {
    if (query.includes("platform_api")) {
      if (this.total === null) return { errors: [{ message: "not authorized for platform_api" }] };
      return {
        data: {
          platform_api: {
            daily_limit: { total: this.total, consumption: this.consumption },
          },
        },
      };
    }
    if (query.includes("next_items_page")) {
      const [boardId, offset] = String(variables["cursor"]).split(":");
      const found = this.boards.find((b) => b.id === boardId);
      if (found === undefined) return { data: { next_items_page: { cursor: null, items: [] } } };
      return {
        data: {
          next_items_page: this.page(found, Number(offset), Number(variables["limit"]), variables),
        },
      };
    }
    const ids = variables["ids"] as string[] | undefined;
    if (query.includes("items_page")) {
      if ((ids ?? []).length > this.maxBoards) {
        return { errors: [{ message: "Query has a max complexity of 5000000" }] };
      }
      const boards = this.boards
        .filter((b) => ids?.includes(b.id) === true)
        .map((b) => ({
          id: b.id,
          items_page: this.page(b, 0, Number(variables["limit"]), variables),
        }));
      return { data: { boards } };
    }
    const listed =
      ids === undefined
        ? this.boards.filter((b) => b.hidden !== true)
        : this.boards.filter((b) => ids.includes(b.id));
    const limit = Number(variables["limit"]);
    const page = Number(variables["page"] ?? 1);
    return {
      data: {
        boards: listed.slice((page - 1) * limit, page * limit).map((b) => ({
          id: b.id,
          name: b.name,
          type: b.type ?? "board",
          hierarchy_type: b.multiLevel === true ? "multi_level" : "classic",
          columns: b.columns ?? [],
        })),
      },
    };
  }

  private page(
    found: FakeBoard,
    offset: number,
    limit: number,
    variables: Record<string, unknown>,
  ): object {
    const sorted = [...found.items]
      .sort((a, b) => b.updatedAt - a.updatedAt)
      .filter((i) => new Date(i.updatedAt).toISOString().slice(0, 10) <= lastDay(variables));
    const wanted = variables["columnIds"] as string[];
    const end = offset + limit;
    return {
      cursor:
        end < sorted.length
          ? `${found.id}:${String(end + found.items.length - sorted.length)}`
          : null,
      items: sorted.slice(offset, end).map((i) => ({
        id: i.id,
        name: i.name,
        url: `https://acme.monday.com/boards/${found.id}/pulses/${i.id}`,
        created_at: new Date(DAY_START - 24 * HOUR).toISOString(),
        updated_at: new Date(i.updatedAt).toISOString(),
        group: { title: "Group" },
        parent_item: i.parent === undefined ? null : { id: i.parent },
        creator: { id: "77", name: "Dana", email: "dana@example.com" },
        subitems: (i.subitems ?? []).map((s) => ({ id: s.id, board: { id: s.board } })),
        column_values:
          variables["withColumns"] === true
            ? (i.values ?? []).filter((v) => wanted.includes(String(v["id"])))
            : undefined,
        updates: (i.updates ?? []).map((text_body) => ({ text_body })),
      })),
    };
  }
}

export function mondayHarness(fake: FakeMonday, options: { config?: NimbusMondayToml } = {}) {
  const db: Database = createMemoryIndexDb();
  const secrets: Record<string, string | null> = {
    "monday.api_token": TOKEN,
    "monday.user_id": "42",
    "monday.base_url": "https://acme.monday.com",
  };
  const clock = { now: DAY_START + HOUR };
  const context = (): SyncContext => ({
    ...syncTestContext(db, createStubVault(secrets), "monday"),
    rateLimiter: {
      acquire: async () => {},
      penalise: () => {},
    } as unknown as SyncContext["rateLimiter"],
  });
  const config = options.config;
  // A new syncable each run, as after a restart: everything kept is in the cursor and the database.
  const run = (cursor: string | null): Promise<SyncResult> =>
    createMondaySyncable({
      ensureMondayMcpRunning: async () => {},
      fetch: fake.fetch,
      now: () => clock.now,
      ...(config === undefined ? {} : { config: () => config }),
    }).sync(context(), cursor);
  const meta = (id: string): Record<string, unknown> | undefined => {
    const row = db
      .query("SELECT metadata FROM item WHERE service = 'monday' AND external_id = ?")
      .get(id) as { metadata: string } | null;
    return row === null ? undefined : (JSON.parse(row.metadata) as Record<string, unknown>);
  };
  const ids = (): string[] =>
    (
      db
        .query("SELECT external_id AS id FROM item WHERE service = 'monday' ORDER BY external_id")
        .all() as { id: string }[]
    ).map((r) => r.id);
  return { db, secrets, clock, context, run, meta, ids };
}
