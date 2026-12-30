/**
 * Opening one item by its address, `https://<account>.monday.com/boards/<board>/pulses/<item>`.
 * Only the signed-in account's host, only https. One call, taken from the day's budget by
 * `reserveMondayCall`, and the row is written as the sync writes it.
 */

import { DEFAULT_MONDAY_CONFIG, type NimbusMondayToml } from "../../config/monday-toml.ts";
import { itemPrimaryKey } from "../../index/item-key.ts";
import {
  FETCH_ONE_TIMEOUT_MS,
  type FetchOneResult,
  RateLimitError,
  type SyncContext,
  UnauthenticatedError,
} from "../../sync/types.ts";
import { isoDay } from "../../util/calendar-week.ts";
import type { NimbusVault } from "../../vault/nimbus-vault.ts";
import { readConnectorSecret } from "../connector-vault.ts";
import { asRecord, extractRecords, stringField } from "../unknown-record.ts";
import {
  MondayCursorExpired,
  MondayDailyLimit,
  type MondayFetch,
  MondayRefused,
  MondayTooComplex,
  mondayQuery,
} from "./api.ts";
import { boardsOf } from "./boards.ts";
import { dayPlan } from "./budget.ts";
import { chooseColumns } from "./columns.ts";
import { upsertMondayItem } from "./item-row.ts";
import { ITEM_BY_ID_QUERY } from "./queries.ts";

const SERVICE_ID = "monday";
const HOST_RE = /^[a-z0-9-]+\.monday\.com$/;
const PATH_RE = /^\/boards\/\d{1,20}\/pulses\/(\d{1,20})\/?$/;

export type MondayFetchOneOptions = {
  config?: (() => NimbusMondayToml) | undefined;
  fetch?: MondayFetch | undefined;
  now: () => number;
  /** Whether the connector was removed since this fetch started. */
  removed?: (() => boolean) | undefined;
};

/** The item id of an item's address, on whatever account; `null` for any other address. */
function itemIdFromUrl(url: string): { readonly id: string; readonly host: string } | null {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return null;
  }
  if (parsed.protocol !== "https:" || parsed.port !== "" || !HOST_RE.test(parsed.host)) return null;
  const id = PATH_RE.exec(parsed.pathname)?.[1];
  return id === undefined ? null : { id, host: parsed.host };
}

/** Whether a fetch of `url` would ask monday: an item's address on the signed-in account. */
export function mondayFetchOneUrlIsSupported(url: string, baseUrl: string | null): boolean {
  const item = itemIdFromUrl(url);
  return item !== null && baseUrl === `https://${item.host}`;
}

export async function mondayConfiguredBaseUrl(vault: NimbusVault): Promise<string | null> {
  return await readConnectorSecret(vault, "monday", "base_url");
}

/** Takes a fetch's call from the day's budget; false when none is left. */
export function reserveMondayCall(ctx: SyncContext, options: MondayFetchOneOptions): boolean {
  const config = options.config?.() ?? DEFAULT_MONDAY_CONFIG;
  const day = isoDay(options.now());
  if (dayPlan(ctx.callBudget().read(day), config.dailyCalls).remaining <= 0) return false;
  ctx.callBudget().count(day);
  return true;
}

function missFor(err: unknown): FetchOneResult {
  if (err instanceof RateLimitError) return { status: "rate_limited" };
  let reason: "unauthorized" | "upstream_error" | "unreachable" = "unreachable";
  if (err instanceof UnauthenticatedError) reason = "unauthorized";
  else if (
    err instanceof MondayRefused ||
    err instanceof MondayTooComplex ||
    err instanceof MondayCursorExpired
  ) {
    reason = "upstream_error";
  }
  return { status: "not_found", reason };
}

export async function fetchMondayItem(
  ctx: SyncContext,
  url: string,
  options: MondayFetchOneOptions,
): Promise<FetchOneResult> {
  const requested = itemIdFromUrl(url);
  if (requested === null) return { status: "unsupported_url" };
  const [token, baseUrl] = await Promise.all([
    ctx.getSecret("api_token"),
    ctx.getSecret("base_url"),
  ]);
  if (!token || !baseUrl) return { status: "not_found", reason: "no_credential" };
  if (baseUrl !== `https://${requested.host}`) return { status: "unsupported_url" };

  const now = options.now();
  let data: Record<string, unknown>;
  try {
    ({ data } = await mondayQuery(
      token,
      ITEM_BY_ID_QUERY,
      { ids: [requested.id] },
      { fetch: options.fetch, now, timeoutMs: FETCH_ONE_TIMEOUT_MS },
    ));
  } catch (err) {
    const plan = dayPlan(ctx.callBudget().read(isoDay(now)), undefined);
    if (err instanceof MondayDailyLimit && !plan.totalKnown) {
      ctx.callBudget().markSmallAccount(isoDay(now));
    }
    return missFor(err);
  }
  // Removal has deleted, or is about to delete, everything of monday.com: write nothing after it.
  if (options.removed?.() === true) return { status: "not_found", reason: "no_credential" };
  const item = extractRecords(data, "items")[0];
  const board = asRecord(item?.["board"]);
  const [info] = boardsOf({ boards: board === undefined ? [] : [board] }).boards;
  // An archived or deleted item is left as the sync leaves it: it reads no such item.
  if (
    item === undefined ||
    info === undefined ||
    (stringField(item, "state") ?? "active") !== "active"
  ) {
    return { status: "not_found", reason: "absent" };
  }
  const config = options.config?.() ?? DEFAULT_MONDAY_CONFIG;
  const written = upsertMondayItem(
    ctx,
    item,
    {
      id: info.id,
      name: info.name,
      choice: chooseColumns(info.columns, config.boards.get(info.id)),
    },
    now,
  );
  return written
    ? { status: "indexed", itemId: itemPrimaryKey(SERVICE_ID, requested.id) }
    : { status: "not_found", reason: "upstream_error" };
}
