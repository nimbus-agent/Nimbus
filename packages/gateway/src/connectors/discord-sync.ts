import {
  DEFAULT_NIMBUS_DISCORD_TOML,
  type DiscordHistoryDays,
  discordHistoryDepthDays,
} from "../config/nimbus-toml-discord.ts";
import { failWhenEveryPartFailed, httpFailed, unexpectedAnswer } from "../sync/request-failed.ts";
import {
  RateLimitError,
  type Syncable,
  type SyncContext,
  type SyncRequestFailedError,
  type SyncResult,
  syncNoopResult,
} from "../sync/types.ts";
import { type DiscordList, type DiscordUsage, discordList } from "./discord-api.ts";
import {
  type DiscordSyncCursorV1,
  decodeCursor,
  encodeCursor,
  roundOver,
} from "./discord-cursor.ts";
import { discordIdAt, discordMessageDate } from "./discord-message-dates.ts";
import {
  historyEdge,
  newestId,
  OLDER_PAGE_SIZE,
  olderPageDue,
  olderStart,
  readOlderPage,
} from "./discord-older-pages.ts";
import { asRecord, stringField } from "./unknown-record.ts";

const SERVICE_ID = "discord";
const MAX_API_CALLS_PER_SYNC = 8;
const PAGE_SIZE = 50;
/** How far before now an empty channel's position is set: more than a clock is likely to be off. */
const EMPTY_CHANNEL_MARGIN_MS = 10 * 60_000;

const TEXT_CHANNEL_TYPES = new Set([0, 5]);

type DiscordAcc = DiscordUsage & {
  upserted: number;
  /** Channels read plus everything that failed, and the failures. A read channel list stores nothing, so it is not counted. */
  attempted: number;
  readonly failures: SyncRequestFailedError[];
  /** Servers and channels the bot may not read. */
  refused: number;
  /** This run read the server list, so it saw its round from the start. */
  startedRound: boolean;
};

type StateRef = {
  s: DiscordSyncCursorV1;
  /** The lowest message id this run reads back to; none for all of them. */
  readonly edge: bigint | undefined;
};

function displayNameFromDiscordAuthor(author: Record<string, unknown>): string {
  const gn = stringField(author, "global_name");
  const un = stringField(author, "username");
  if (gn !== undefined && gn !== "") {
    return gn;
  }
  if (un !== undefined && un !== "") {
    return un;
  }
  return "unknown";
}

function discordGuildIdsFromJson(json: readonly unknown[]): string[] {
  const ids: string[] = [];
  for (const g of json) {
    const gr = asRecord(g);
    const id = gr === undefined ? undefined : stringField(gr, "id");
    if (id !== undefined && id !== "") {
      ids.push(id);
    }
  }
  return ids;
}

function discordTextChannelIdsFromJson(json: readonly unknown[]): string[] {
  const chIds: string[] = [];
  for (const ch of json) {
    const cr = asRecord(ch);
    if (cr === undefined) {
      continue;
    }
    const id = stringField(cr, "id");
    const type = cr["type"];
    if (id !== undefined && id !== "" && typeof type === "number" && TEXT_CHANNEL_TYPES.has(type)) {
      chIds.push(id);
    }
  }
  return chIds;
}

function upsertOneDiscordMessageIfValid(
  ctx: SyncContext,
  mr: Record<string, unknown>,
  guildId: string,
  channelId: string,
  now: number,
): boolean {
  const mid = stringField(mr, "id");
  const content = typeof mr["content"] === "string" ? mr["content"] : "";
  const author = asRecord(mr["author"]);
  if (mid === undefined || mid === "" || author === undefined) {
    return false;
  }
  const authorSnowflake = stringField(author, "id");
  const full = content;
  const preview = full.length > 512 ? full.slice(0, 512) : full;
  const titleBase =
    preview.trim() === ""
      ? displayNameFromDiscordAuthor(author)
      : preview.replaceAll(/\s+/g, " ").slice(0, 80);
  const title = titleBase.length > 512 ? titleBase.slice(0, 512) : titleBase;
  const url = `https://discord.com/channels/${guildId}/${channelId}/${mid}`;
  const authorId =
    authorSnowflake !== undefined && authorSnowflake !== ""
      ? ctx.resolvePerson({
          discordUserId: authorSnowflake,
          displayName: displayNameFromDiscordAuthor(author),
        })
      : null;
  ctx.upsertItem({
    service: SERVICE_ID,
    type: "message",
    externalId: `${channelId}:${mid}`,
    title,
    body: full,
    url,
    canonicalUrl: url,
    modifiedAt: discordMessageDate(mr) ?? now,
    authorId,
    metadata: {
      guildId,
      channelId,
      messageId: mid,
    },
    pinned: false,
    syncedAt: now,
  });
  return true;
}

function discordUpsertMessagesFromPage(
  ctx: SyncContext,
  guildId: string,
  channelId: string,
  messages: readonly unknown[],
  now: number,
  acc: DiscordAcc,
): void {
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const mr = asRecord(messages[i]);
    if (mr === undefined) {
      continue;
    }
    if (upsertOneDiscordMessageIfValid(ctx, mr, guildId, channelId, now)) {
      acc.upserted += 1;
    }
  }
}

/** Starts a round: the servers are read again, and what each channel has read is kept. */
async function discordFetchGuildList(
  ctx: SyncContext,
  token: string,
  ref: StateRef,
  acc: DiscordAcc,
  finish: (n: DiscordSyncCursorV1, h: boolean) => SyncResult,
): Promise<SyncResult | undefined> {
  acc.startedRound = true;
  const read = await discordList(ctx, token, "/users/@me/guilds", "discord servers", acc);
  if (read.kind === "failed") throw read.error;
  if (read.kind === "refused") throw httpFailed("discord servers", read.status);
  const ids = discordGuildIdsFromJson(read.list);
  ref.s = roundOver(ids, ref.s);
  return ids.length === 0 ? finish(ref.s, false) : undefined;
}

/** A server or channel that gave no list: counted for the run's warning, or logged as failed. */
function notePartNotRead(
  ctx: SyncContext,
  acc: DiscordAcc,
  read: Exclude<DiscordList, { kind: "list" }>,
): void {
  if (read.kind === "refused") {
    acc.refused += 1;
    return;
  }
  acc.attempted += 1;
  acc.failures.push(read.error);
  ctx.logger.warn(
    { serviceId: SERVICE_ID, reason: read.error.message },
    "discord sync: a server or channel could not be read; it is tried again next round",
  );
}

function discordFinishIfGuildsExhausted(
  ref: StateRef,
  finish: (n: DiscordSyncCursorV1, h: boolean) => SyncResult,
): SyncResult | undefined {
  if (ref.s.guildIndex < ref.s.guildIds.length) {
    return undefined;
  }
  // An older page is due and this round got nearer to it: the next round comes soon.
  const hasMore = ref.s.olderStored === true && ref.s.olderDue === true;
  return finish(roundOver([], ref.s), hasMore);
}

async function discordFetchChannelList(
  ctx: SyncContext,
  token: string,
  guildId: string,
  ref: StateRef,
  acc: DiscordAcc,
): Promise<void> {
  const path = `/guilds/${encodeURIComponent(guildId)}/channels`;
  const read = await discordList(ctx, token, path, "discord channels", acc);
  let channelIds: string[] = [];
  if (read.kind === "list") {
    channelIds = discordTextChannelIdsFromJson(read.list);
  } else {
    notePartNotRead(ctx, acc, read);
  }
  ref.s = {
    ...ref.s,
    guildIndex: channelIds.length === 0 ? ref.s.guildIndex + 1 : ref.s.guildIndex,
    channelIds,
    channelIndex: 0,
  };
}

/** The visit to this channel is over; `olderDue` when it still has an older page to read. */
function leaveChannel(s: DiscordSyncCursorV1, olderDue: boolean): DiscordSyncCursorV1 {
  const next = { ...s, channelIndex: s.channelIndex + 1 };
  delete next.phase;
  return olderDue ? { ...next, olderDue: true } : next;
}

/**
 * One page of a channel's new messages. Discord answers newest first, and with `after` it gives the
 * messages directly after that id, so a full page has more behind it and the channel is asked
 * again. A first read takes the newest page and ends the visit, so every channel has its newest
 * messages before any has an older page.
 */
async function discordReadNewMessages(
  ctx: SyncContext,
  token: string,
  guildId: string,
  channelId: string,
  ref: StateRef,
  acc: DiscordAcc,
  now: number,
): Promise<void> {
  const after = ref.s.lastMsgByChannel[channelId];
  const from = after === undefined ? "" : `&after=${encodeURIComponent(after)}`;
  const path = `/channels/${encodeURIComponent(channelId)}/messages?limit=${String(PAGE_SIZE)}${from}`;
  const read = await discordList(ctx, token, path, "discord messages", acc);
  if (read.kind !== "list") {
    notePartNotRead(ctx, acc, read);
    ref.s = leaveChannel(ref.s, false);
    return;
  }
  acc.attempted += 1;
  discordUpsertMessagesFromPage(ctx, guildId, channelId, read.list, now, acc);
  const known = after === undefined ? undefined : ref.s.olderByChannel[channelId];
  const older = known ?? olderStart(after, read.list, PAGE_SIZE);
  // An empty channel gets a position too: more than a page may arrive before the next round.
  const position =
    newestId(read.list) ??
    after ??
    (read.list.length === 0 ? discordIdAt(now - EMPTY_CHANNEL_MARGIN_MS) : undefined);
  if (position === undefined || older === undefined) {
    // No message had a usable id, so nothing says where the channel was read to.
    ref.s = leaveChannel(ref.s, false);
    return;
  }
  const next: DiscordSyncCursorV1 = {
    ...ref.s,
    lastMsgByChannel: { ...ref.s.lastMsgByChannel, [channelId]: position },
    olderByChannel: { ...ref.s.olderByChannel, [channelId]: older },
  };
  const due = olderPageDue(older, ref.edge) !== undefined;
  if (after === undefined) ref.s = leaveChannel({ ...next, olderStored: true }, due);
  else if (position !== after && read.list.length >= PAGE_SIZE) ref.s = next;
  else ref.s = due ? { ...next, phase: "older" } : leaveChannel(next, false);
}

/** One page of a channel's older messages, at most one a visit. Those before the edge are not stored. */
async function discordReadOlderMessages(
  ctx: SyncContext,
  token: string,
  guildId: string,
  channelId: string,
  ref: StateRef,
  acc: DiscordAcc,
  now: number,
): Promise<void> {
  // Time, or a lower setting after a restart, may have passed the page since the last run.
  const before = olderPageDue(ref.s.olderByChannel[channelId], ref.edge);
  if (before === undefined) {
    ref.s = leaveChannel(ref.s, false);
    return;
  }
  const path = `/channels/${encodeURIComponent(channelId)}/messages?limit=${String(OLDER_PAGE_SIZE)}&before=${before}`;
  const read = await discordList(ctx, token, path, "discord older messages", acc);
  const page = read.kind === "list" ? readOlderPage(read.list, ref.edge) : undefined;
  if (page === undefined) {
    const error = unexpectedAnswer("discord older messages");
    notePartNotRead(ctx, acc, read.kind === "list" ? { kind: "failed", error } : read);
    ref.s = leaveChannel(ref.s, false);
    return;
  }
  acc.attempted += 1;
  discordUpsertMessagesFromPage(ctx, guildId, channelId, page.keep, now, acc);
  if ("before" in page.next && BigInt(page.next.before) >= BigInt(before)) {
    // The answer went no further back, so asking again soon would not either.
    ref.s = leaveChannel(ref.s, false);
    return;
  }
  const olderByChannel = { ...ref.s.olderByChannel, [channelId]: page.next };
  const due = olderPageDue(page.next, ref.edge) !== undefined;
  ref.s = leaveChannel({ ...ref.s, olderByChannel, olderStored: true }, due);
}

/** Moves on to the next server once every channel of this one was visited. */
function leaveFinishedGuild(ref: StateRef): boolean {
  if (ref.s.channelIds.length === 0 || ref.s.channelIndex < ref.s.channelIds.length) return false;
  ref.s = { ...ref.s, guildIndex: ref.s.guildIndex + 1, channelIds: [], channelIndex: 0 };
  return true;
}

async function discordSyncTick(
  ctx: SyncContext,
  token: string,
  now: number,
  ref: StateRef,
  acc: DiscordAcc,
  finish: (n: DiscordSyncCursorV1, h: boolean) => SyncResult,
): Promise<SyncResult | undefined> {
  if (ref.s.guildIds.length === 0) {
    return discordFetchGuildList(ctx, token, ref, acc, finish);
  }

  const doneGuilds = discordFinishIfGuildsExhausted(ref, finish);
  if (doneGuilds !== undefined) {
    return doneGuilds;
  }

  const guildId = ref.s.guildIds[ref.s.guildIndex] ?? "";
  if (guildId === "") {
    ref.s = { ...ref.s, guildIndex: ref.s.guildIndex + 1, channelIds: [], channelIndex: 0 };
    return undefined;
  }

  if (ref.s.channelIds.length === 0) {
    await discordFetchChannelList(ctx, token, guildId, ref, acc);
    return undefined;
  }

  if (leaveFinishedGuild(ref)) return undefined;

  const channelId: string = ref.s.channelIds[ref.s.channelIndex] ?? "";
  if (channelId === "") {
    ref.s = { ...ref.s, channelIndex: ref.s.channelIndex + 1 };
    return undefined;
  }

  const readPage = ref.s.phase === "older" ? discordReadOlderMessages : discordReadNewMessages;
  await readPage(ctx, token, guildId, channelId, ref, acc, now);
  return undefined;
}

/** A run that a rate limit ends has stored what it read, so the next one goes on from there. */
async function tickKeepingProgress(
  ...args: Parameters<typeof discordSyncTick>
): Promise<SyncResult | undefined> {
  try {
    return await discordSyncTick(...args);
  } catch (err) {
    if (!(err instanceof RateLimitError)) throw err;
    throw new RateLimitError(err.retryAfter, err.message, {
      resumeCursor: encodeCursor(args[3].s),
    });
  }
}

export type DiscordSyncableOptions = {
  ensureDiscordMcpRunning: () => Promise<void>;
  /** `[connectors.discord] history_days`; absent means its default. */
  historyDays?: DiscordHistoryDays;
};

export function createDiscordSyncable(options: DiscordSyncableOptions): Syncable {
  const historyDays = options.historyDays ?? DEFAULT_NIMBUS_DISCORD_TOML.historyDays;
  return {
    serviceId: SERVICE_ID,
    defaultIntervalMs: 5 * 60 * 1000,
    initialSyncDepthDays: discordHistoryDepthDays(historyDays),
    async sync(ctx: SyncContext, cursor: string | null): Promise<SyncResult> {
      const t0 = performance.now();
      await options.ensureDiscordMcpRunning();
      const enabled = await ctx.getSecret("enabled");
      const token = await ctx.getSecret("bot_token");
      if (enabled !== "1" || token === null || token === "") {
        return syncNoopResult(cursor, t0);
      }

      const now = Date.now();
      const ref: StateRef = {
        s: decodeCursor(cursor) ?? roundOver([]),
        edge: historyEdge(historyDays, now),
      };

      const acc: DiscordAcc = {
        upserted: 0,
        bytesTransferred: 0,
        apiCalls: 0,
        attempted: 0,
        failures: [],
        refused: 0,
        startedRound: false,
      };

      const finish = (next: DiscordSyncCursorV1, hasMore: boolean): SyncResult => {
        if (acc.refused > 0) {
          ctx.logger.warn(
            { serviceId: SERVICE_ID, skipped: acc.refused },
            "discord sync: the bot may not read some servers or channels; they were skipped",
          );
        }
        // A failed run keeps its cursor. One that resumed a round would meet the same failing part
        // first for ever, so it only logs.
        if (acc.startedRound) failWhenEveryPartFailed(acc.attempted, acc.failures);
        return {
          cursor: encodeCursor(next),
          itemsUpserted: acc.upserted,
          itemsDeleted: 0,
          hasMore,
          durationMs: Math.round(performance.now() - t0),
          bytesTransferred: acc.bytesTransferred,
        };
      };

      while (acc.apiCalls < MAX_API_CALLS_PER_SYNC) {
        const early = await tickKeepingProgress(ctx, token, now, ref, acc, finish);
        if (early !== undefined) {
          return early;
        }
      }

      // The last call may have finished the round: no further run is needed to say so.
      leaveFinishedGuild(ref);
      return discordFinishIfGuildsExhausted(ref, finish) ?? finish(ref.s, true);
    },
  };
}
