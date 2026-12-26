/**
 * How far back a channel is read. Each channel has one bound, `before`, that moves down a page at a
 * time until it reaches the edge that `[connectors.discord] history_days` sets, or Discord's oldest
 * message. The bound is exact, so raising the setting later goes on from it without a gap.
 */
import type { DiscordHistoryDays } from "../config/nimbus-toml-discord.ts";
import { isDiscordId, type OlderPosition } from "./discord-cursor.ts";
import { discordIdAt } from "./discord-message-dates.ts";
import { asRecord } from "./unknown-record.ts";

/** The most Discord gives for one request. */
export const OLDER_PAGE_SIZE = 100;
const DAY_MS = 86_400_000;

/** The lowest id to read, or none for the whole channel. */
export function historyEdge(days: DiscordHistoryDays, now: number): bigint | undefined {
  return days === "all" ? undefined : BigInt(discordIdAt(now - days * DAY_MS));
}

/** The bound to ask below, when this channel still has an older page to read. */
export function olderPageDue(
  at: OlderPosition | undefined,
  edge: bigint | undefined,
): string | undefined {
  if (at === undefined || "start" in at) return undefined;
  return edge === undefined || BigInt(at.before) > edge ? at.before : undefined;
}

function idOf(message: unknown): bigint | undefined {
  const id = asRecord(message)?.["id"];
  return isDiscordId(id) ? BigInt(id) : undefined;
}

function idsOf(page: readonly unknown[]): bigint[] {
  return page.map(idOf).filter((id) => id !== undefined);
}

const lowest = (ids: readonly bigint[]): bigint | undefined =>
  ids.reduce<bigint | undefined>((a, b) => (a === undefined || b < a ? b : a), undefined);
const highest = (ids: readonly bigint[]): bigint | undefined =>
  ids.reduce<bigint | undefined>((a, b) => (a === undefined || b > a ? b : a), undefined);

/** The page's newest message, whatever the order. */
export function newestId(page: readonly unknown[]): string | undefined {
  return highest(idsOf(page))?.toString();
}

/** Where the older messages start after a page; nothing when the page does not say. */
function positionAfter(page: readonly unknown[], pageSize: number): OlderPosition | undefined {
  const oldest = lowest(idsOf(page));
  if (page.length > 0 && oldest === undefined) return undefined;
  if (oldest === undefined || page.length < pageSize) return { start: true };
  return { before: String(oldest) };
}

/**
 * Where a channel's older messages start once its new ones were read. A channel with a position but
 * no bound was read before this existed: what it stored below that position is not known, so the
 * reading starts at it.
 */
export function olderStart(
  position: string | undefined,
  page: readonly unknown[],
  pageSize: number,
): OlderPosition | undefined {
  return position === undefined
    ? positionAfter(page, pageSize)
    : { before: String(BigInt(position) + 1n) };
}

export type OlderPage = {
  /** The messages at or above the edge. */
  readonly keep: readonly unknown[];
  readonly next: OlderPosition;
};

/** What to store of an older page and where the next one starts; nothing when no id was usable. */
export function readOlderPage(
  page: readonly unknown[],
  edge: bigint | undefined,
): OlderPage | undefined {
  const next = positionAfter(page, OLDER_PAGE_SIZE);
  if (next === undefined) return undefined;
  const isBelow = (id: bigint): boolean => edge !== undefined && id < edge;
  const below = highest(idsOf(page).filter(isBelow));
  const keep = page.filter((m) => {
    const id = idOf(m);
    return id !== undefined && !isBelow(id);
  });
  return { keep, next: below === undefined ? next : { before: String(below + 1n) } };
}
