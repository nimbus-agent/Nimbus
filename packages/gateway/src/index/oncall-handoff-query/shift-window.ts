/** Which shift the handoff covers, and who holds it. */

import type { Database } from "bun:sqlite";
import { utcMinute } from "../../util/utc-text.ts";
import { queryOncallNow } from "../oncall-now-query.ts";
import type { OncallSource } from "../oncall-shift-types.ts";
import {
  HANDOFF_DEFAULT_WINDOW_MS,
  HANDOFF_MAX_SHIFT_WINDOW_MS,
  HANDOFF_SHIFT_CAP,
} from "./limits.ts";
import type {
  HandoffServiceBinding,
  HandoffShift,
  HandoffShiftSection,
  HandoffWindow,
  OncallHandoffOptions,
} from "./types.ts";

function toShift(s: {
  source: OncallSource;
  userName: string;
  scheduleName: string | null;
  policyName: string | null;
  level: number | null;
  startMs: number | null;
  endMs: number | null;
  isMe: boolean;
}): HandoffShift {
  return {
    source: s.source,
    userName: s.userName,
    scheduleName: s.scheduleName,
    policyName: s.policyName,
    level: s.level,
    startMs: s.startMs,
    endMs: s.endMs,
    isMe: s.isMe,
  };
}

export function resolveWindow(
  opts: OncallHandoffOptions,
  mine: readonly HandoffShift[],
  hasAnyShiftRows: boolean,
): HandoffWindow {
  const now = opts.nowMs;
  const { sinceMs, untilMs } = opts;
  if (sinceMs !== undefined || untilMs !== undefined) {
    const toMs = untilMs ?? now;
    const fromMs = sinceMs ?? toMs - HANDOFF_DEFAULT_WINDOW_MS;
    const sinceReason =
      untilMs === undefined
        ? "You gave the window with --since; it ends now."
        : "You gave the window with --since and --until.";
    const reason =
      sinceMs === undefined
        ? `You gave only --until, so the window is the ${String(HANDOFF_DEFAULT_WINDOW_MS / 3_600_000)} hours before it.`
        : sinceReason;
    return { fromMs, toMs, basis: "explicit", reason };
  }
  const starts = mine
    .filter((s) => s.startMs !== null && s.startMs <= now)
    .map((s) => s.startMs as number);
  if (starts.length > 0) {
    const first = Math.min(...starts);
    const fromMs = Math.max(first, now - HANDOFF_MAX_SHIFT_WINDOW_MS);
    const cappedNote =
      fromMs === first
        ? ""
        : ` Your shift began ${utcMinute(first)}, earlier than the ${String(HANDOFF_MAX_SHIFT_WINDOW_MS / 86_400_000)}-day limit, so the window starts at the limit.`;
    return {
      fromMs,
      toMs: now,
      basis: "own_shift",
      reason: `Your current on-call shift began ${utcMinute(first)}; the window runs from there to now.${cappedNote}`,
    };
  }
  let why: string;
  if (!hasAnyShiftRows) {
    why = "no on-call shifts are indexed";
  } else if (mine.length > 0) {
    why = "your shift carries no start time (Jira Service Management shifts have none)";
  } else {
    why = "no indexed shift is marked as yours";
  }
  return {
    fromMs: now - HANDOFF_DEFAULT_WINDOW_MS,
    toMs: now,
    basis: "default",
    reason: `The last ${String(HANDOFF_DEFAULT_WINDOW_MS / 3_600_000)} hours, because ${why}.`,
  };
}

export function lastSync(db: Database, connectorId: string): number | null {
  const row = db
    .query("SELECT last_sync_at FROM sync_state WHERE connector_id = ? LIMIT 1")
    .get(connectorId) as { last_sync_at: number | null } | null;
  const at = row?.last_sync_at ?? null;
  return at === null || !Number.isFinite(at) ? null : at;
}

export function readShiftSection(
  opts: OncallHandoffOptions,
  db: Database,
  configs: readonly HandoffServiceBinding[],
  term: string | undefined,
): { section: HandoffShiftSection; hasRows: boolean } {
  const r = queryOncallNow(db, {
    nowMs: opts.nowMs,
    ownFirst: true,
    serviceConfigs: configs.map((c) => ({
      serviceId: c.serviceId,
      pagerdutyServices: c.pagerdutyServices,
    })),
    ...(term === undefined ? {} : { term }),
  });
  const all = r.shifts.map(toShift);
  return {
    hasRows: r.status !== "no_data",
    section: {
      status: r.status,
      mine: all.filter((s) => s.isMe),
      onCallNow: all.slice(0, HANDOFF_SHIFT_CAP),
      next: r.next.map(toShift).slice(0, HANDOFF_SHIFT_CAP),
      sources: r.sources,
    },
  };
}
