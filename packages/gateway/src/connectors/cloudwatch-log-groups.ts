// The log groups, a page per run: each group is a command of its own, and the alarms of the same run must not
// wait for hundreds of them.

import { awsCliFailed, notJson } from "../sync/request-failed.ts";
import type { SyncContext } from "../sync/types.ts";
import {
  awsNextToken,
  extractArray,
  parseAwsReply,
  parseJson,
  type RunAwsCli,
} from "./_lib/aws-cli.ts";
import { mapCloudwatchLogGroupToItem } from "./cloudwatch-log-group-mapping.ts";
import { asRecord, numberField, stringField } from "./unknown-record.ts";

const MAX_LOG_GROUPS = 500;
const PAGE_SIZE = 50;
const ROUND_EVERY_MS = 10 * 60_000;
// Per-group stream peek: a small cap for a COUNT + last-activity timestamp only
// (stream METADATA — never stream events).
const MAX_STREAMS_PER_GROUP = 50;

/** How far a round has come. Without `token` it is over. */
export type LogGroupsPlace = {
  readonly startedMs: number;
  readonly seen: number;
  readonly token?: string;
};

export function logGroupsPlaceOf(raw: unknown): LogGroupsPlace | undefined {
  const place = asRecord(raw);
  const startedMs = place === undefined ? undefined : numberField(place, "startedMs");
  const seen = place === undefined ? undefined : numberField(place, "seen");
  if (place === undefined || startedMs === undefined || seen === undefined) return undefined;
  const token = stringField(place, "token");
  return { startedMs, seen, ...(token === undefined || token === "" ? {} : { token }) };
}

/** A round goes on in every run; the next one begins ten minutes after the last one began. */
export function areLogGroupsDue(place: LogGroupsPlace | undefined, nowMs: number): boolean {
  if (place === undefined || place.token !== undefined) return true;
  return nowMs < place.startedMs || nowMs - place.startedMs >= ROUND_EVERY_MS;
}

interface StreamSummary {
  readonly streamCount: number;
  readonly lastEventTimestamp?: number;
  readonly bytes: number;
}

/**
 * Peek a log group's STREAM metadata (`describe-log-streams`, ordered by last
 * event time) for a stream COUNT + the most-recent `lastEventTimestamp`. Stream
 * metadata is permitted; stream EVENTS are NOT — there is no `get-log-events`
 * call here. Best-effort: a failure yields a zero-count summary.
 */
async function peekStreams(
  run: RunAwsCli,
  ctx: SyncContext,
  logGroupName: string,
): Promise<StreamSummary> {
  const res = await run(ctx, [
    "logs",
    "describe-log-streams",
    "--log-group-name",
    logGroupName,
    "--order-by",
    "LastEventTime",
    "--descending",
    "--limit",
    String(MAX_STREAMS_PER_GROUP),
  ]);
  const bytes = res.text.length;
  if (!res.ok) {
    return { streamCount: 0, bytes };
  }
  const parsed = parseJson(res.text);
  const streams = extractArray(parsed, "logStreams");
  let lastEventTimestamp: number | undefined;
  for (const entry of streams) {
    const rec = asRecord(entry);
    if (rec === undefined) {
      continue;
    }
    const ts = numberField(rec, "lastEventTimestamp");
    if (ts !== undefined && (lastEventTimestamp === undefined || ts > lastEventTimestamp)) {
      lastEventTimestamp = ts;
    }
  }
  return {
    streamCount: streams.length,
    ...(lastEventTimestamp === undefined ? {} : { lastEventTimestamp }),
    bytes,
  };
}

/** Stores one log group with what its streams say; the number of bytes read, and whether it was stored. */
async function storeLogGroup(
  run: RunAwsCli,
  ctx: SyncContext,
  entry: unknown,
  nowMs: number,
): Promise<{ readonly bytes: number; readonly isStored: boolean }> {
  const rec = asRecord(entry);
  const name = rec === undefined ? undefined : stringField(rec, "logGroupName");
  const { streamCount, lastEventTimestamp, bytes }: Partial<StreamSummary> =
    name === undefined || name === "" ? {} : await peekStreams(run, ctx, name);
  const mapped = mapCloudwatchLogGroupToItem(entry, {
    syncedAt: nowMs,
    ...(streamCount === undefined ? {} : { streamCount }),
    ...(lastEventTimestamp === undefined ? {} : { lastEventTimestamp }),
  });
  if (mapped !== null) ctx.upsertItem(mapped);
  return { bytes: bytes ?? 0, isStored: mapped !== null };
}

/** The next page of the round, or the first of a new one. */
export async function readLogGroups(
  run: RunAwsCli,
  ctx: SyncContext,
  last: LogGroupsPlace | undefined,
  nowMs: number,
): Promise<{ readonly place: LogGroupsPlace; readonly stored: number; readonly bytes: number }> {
  const what = "aws logs describe-log-groups";
  const before = last?.token === undefined ? { startedMs: nowMs, seen: 0 } : last;
  const args = ["logs", "describe-log-groups", "--limit", String(PAGE_SIZE)];
  if (last?.token !== undefined) args.push("--next-token", last.token);
  const res = await run(ctx, args);
  if (!res.ok) throw awsCliFailed(what, res.stderr);
  const answer = parseAwsReply(res.text);
  if (answer === undefined) throw notJson(what);
  const page = extractArray(answer, "logGroups").slice(0, MAX_LOG_GROUPS - before.seen);
  let bytes = res.text.length;
  let stored = 0;
  for (const entry of page) {
    const group = await storeLogGroup(run, ctx, entry, nowMs);
    bytes += group.bytes;
    if (group.isStored) stored += 1;
  }
  const seen = before.seen + page.length;
  const token = seen < MAX_LOG_GROUPS ? awsNextToken(answer, "nextToken") : null;
  return {
    place: { startedMs: before.startedMs, seen, ...(token === null ? {} : { token }) },
    stored,
    bytes,
  };
}
