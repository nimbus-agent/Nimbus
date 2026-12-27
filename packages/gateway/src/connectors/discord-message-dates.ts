/** When a Discord message was sent, and the one-time correction of rows dated by their sync. */
import type { Database } from "bun:sqlite";

import { dbRun } from "../db/write.ts";
import { stringField } from "./unknown-record.ts";

/** Discord's ids hold the milliseconds since this moment above their low 22 bits. */
const DISCORD_EPOCH_MS = 1_420_070_400_000;
const ID_RE = /^\d{15,19}$/;

function msFromId(id: string | undefined): number | undefined {
  if (id === undefined || !ID_RE.test(id)) return undefined;
  return Number(BigInt(id) >> 22n) + DISCORD_EPOCH_MS;
}

/** The lowest id a message sent at `ms` can have. */
export function discordIdAt(ms: number): string {
  return String(BigInt(Math.max(0, Math.floor(ms) - DISCORD_EPOCH_MS)) << 22n);
}

function isoMs(value: string | undefined): number | undefined {
  const ms = value === undefined ? Number.NaN : Date.parse(value);
  return Number.isFinite(ms) ? ms : undefined;
}

/** When it was edited, else when it was sent, else the time in its id. */
export function discordMessageDate(message: Record<string, unknown>): number | undefined {
  return (
    isoMs(stringField(message, "edited_timestamp")) ??
    isoMs(stringField(message, "timestamp")) ??
    msFromId(stringField(message, "id"))
  );
}

/**
 * Until 2026-12-26 each message was stored with the time of its sync as its date, so
 * `modified_at = synced_at` marks those rows. They get the time in their id (`<channel>:<id>`).
 * Run at every start: a corrected row no longer matches. Returns how many it corrected.
 */
export function correctDiscordMessageDates(db: Database): number {
  const id = "substr(external_id, instr(external_id, ':') + 1)";
  return dbRun(
    db,
    `UPDATE item SET modified_at = (CAST(${id} AS INTEGER) >> 22) + ?
     WHERE service = 'discord' AND type = 'message' AND modified_at = synced_at
       AND instr(external_id, ':') > 0
       AND length(${id}) BETWEEN 15 AND 19 AND ${id} NOT GLOB '*[^0-9]*'`,
    [DISCORD_EPOCH_MS],
  ).changes;
}
