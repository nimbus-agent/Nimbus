/** What the Discord sync remembers between two runs: its place in the round, and in each channel. */
import { decodeNimbusJsonCursorObject, encodeNimbusJsonCursor } from "./nimbus-json-cursor.ts";
import { asRecord } from "./unknown-record.ts";

const CURSOR_PREFIX = "nimbus-dsc1:";
const ID_RE = /^\d{1,20}$/;

/** `before`: messages under this id are not read yet. `start`: Discord has none older. */
export type OlderPosition = { readonly before: string } | { readonly start: true };

export type DiscordSyncCursorV1 = {
  guildIds: string[];
  guildIndex: number;
  channelIds: string[];
  channelIndex: number;
  /** The newest message read, by channel. */
  lastMsgByChannel: Record<string, string>;
  /** Absent for a channel last read before `history_days` existed. */
  olderByChannel: Record<string, OlderPosition>;
  /** The channel's new messages are read; its older page is next. */
  phase?: "older";
  /** This round read something that brings the older messages closer. */
  olderStored?: true;
  /** This round left a channel with an older page to read. */
  olderDue?: true;
  /**
   * What this round, which can take several runs, has met so far: whether a channel was read, and
   * the first failure. A round that read nothing and met a failure has failed.
   */
  roundRead: boolean;
  roundFailure: string | null;
};

/** Discord's ids are whole numbers, and are only compared as such. */
export function isDiscordId(id: unknown): id is string {
  return typeof id === "string" && ID_RE.test(id);
}

/** The start of a round over `guildIds`; none is the end of one. What each channel has read is kept. */
export function roundOver(
  guildIds: string[],
  from?: Pick<DiscordSyncCursorV1, "lastMsgByChannel" | "olderByChannel">,
): DiscordSyncCursorV1 {
  return {
    guildIds,
    guildIndex: 0,
    channelIds: [],
    channelIndex: 0,
    lastMsgByChannel: from?.lastMsgByChannel ?? {},
    olderByChannel: from?.olderByChannel ?? {},
    roundRead: false,
    roundFailure: null,
  };
}

export function encodeCursor(c: DiscordSyncCursorV1): string {
  return encodeNimbusJsonCursor(CURSOR_PREFIX, c);
}

function olderPosition(value: unknown): OlderPosition | undefined {
  const rec = asRecord(value);
  if (rec?.["start"] === true) return { start: true };
  const before = rec?.["before"];
  return isDiscordId(before) ? { before } : undefined;
}

/** The entries of `value` that `read` accepts; an entry it refuses is dropped, not the cursor. */
function byChannel<T>(value: unknown, read: (v: unknown) => T | undefined): Record<string, T> {
  const out: Record<string, T> = {};
  for (const [channelId, v] of Object.entries(asRecord(value) ?? {})) {
    const entry = read(v);
    if (entry !== undefined) out[channelId] = entry;
  }
  return out;
}

const isStrings = (v: unknown): v is string[] =>
  Array.isArray(v) && v.every((x) => typeof x === "string");
const isIndex = (v: unknown): v is number => typeof v === "number" && Number.isInteger(v) && v >= 0;

export function decodeCursor(raw: string | null): DiscordSyncCursorV1 | null {
  const rec = decodeNimbusJsonCursorObject(raw, CURSOR_PREFIX);
  if (rec === null) return null;
  const { guildIds, guildIndex, channelIds, channelIndex } = rec;
  if (!isStrings(guildIds) || !isIndex(guildIndex)) return null;
  if (!isStrings(channelIds) || !isIndex(channelIndex)) return null;
  const roundFailure = rec["roundFailure"];
  return {
    guildIds,
    guildIndex,
    channelIds,
    channelIndex,
    lastMsgByChannel: byChannel(rec["lastMsgByChannel"], (v) => (isDiscordId(v) ? v : undefined)),
    olderByChannel: byChannel(rec["olderByChannel"], olderPosition),
    // An older version's cursor does not say, so its round is not judged.
    roundRead: rec["roundRead"] !== false,
    roundFailure: typeof roundFailure === "string" ? roundFailure : null,
    ...(rec["phase"] === "older" ? { phase: "older" as const } : {}),
    ...(rec["olderStored"] === true ? { olderStored: true as const } : {}),
    ...(rec["olderDue"] === true ? { olderDue: true as const } : {}),
  };
}
