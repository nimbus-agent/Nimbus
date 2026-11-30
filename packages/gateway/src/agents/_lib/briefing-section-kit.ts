// The shared pieces of a morning-briefing section builder: the build context, the section output,
// row-part constructors, the source check and the not-connected block. Split out of
// `briefing-build.ts` (Phase 8 S2a) so a section can live in its own file without an import cycle.

import type { GapNote } from "@nimbus-dev/sdk";

import { type ServiceFreshness, serviceFreshness } from "./briefing-sources.ts";
import type {
  BriefingBuildInput,
  BriefingCounts,
  BriefingDay,
  BriefingSectionBlock,
  FreshnessRow,
} from "./briefing-types.ts";

export const MIN = 60_000;
const HOUR = 3_600_000;

/** "4 min ago", "3 h ago", "2 d ago". */
export function ageLabel(nowMs: number, thenMs: number): string {
  const age = Math.max(0, nowMs - thenMs);
  if (age < HOUR) return `${String(Math.floor(age / MIN))} min ago`;
  if (age < 48 * HOUR) return `${String(Math.floor(age / HOUR))} h ago`;
  return `${String(Math.floor(age / (24 * HOUR)))} d ago`;
}

const timeFormatters = new Map<string, Intl.DateTimeFormat>();

/** `HH:mm` of an instant in `tz`. */
export function timeLabel(ms: number, tz: string): string {
  let f = timeFormatters.get(tz);
  if (f === undefined) {
    f = new Intl.DateTimeFormat("en-GB", {
      timeZone: tz,
      hour: "2-digit",
      minute: "2-digit",
      hourCycle: "h23",
    });
    timeFormatters.set(tz, f);
  }
  return f.format(new Date(ms));
}

export type Ctx = {
  readonly input: BriefingBuildInput;
  readonly day: BriefingDay;
  readonly gaps: GapNote[];
  readonly freshness: FreshnessRow[];
};

export type SectionOut = {
  readonly block: BriefingSectionBlock;
  readonly counts: Partial<BriefingCounts>;
};

export const txt = (text: string) => ({ t: "text", text }) as const;
export const plain = (text: string) => ({ t: "plain", text }) as const;
export const link = (title: string, url: string | null) => ({ t: "link", title, url }) as const;

export function moreNote(total: number, shown: number): string[] {
  return total > shown ? [`and ${String(total - shown)} more`] : [];
}

export function addGap(
  ctx: Ctx,
  category: GapNote["category"],
  detail: string,
  remediation?: string,
) {
  ctx.gaps.push(
    remediation === undefined ? { category, detail } : { category, detail, remediation },
  );
}

export function freshnessText(nowMs: number, rows: readonly ServiceFreshness[]): string {
  return rows
    .map((r) => {
      if (!r.connected) return `${r.id} not connected`;
      return r.lastSyncMs === null
        ? `${r.id} never synced`
        : `${r.id} ${ageLabel(nowMs, r.lastSyncMs)}`;
    })
    .join(", ");
}

/** Reads each service's sync state, records the freshness row, and reports whether any is connected. */
export function sourceCheck(ctx: Ctx, section: string, ids: readonly string[]): boolean {
  const rows = serviceFreshness(ctx.input.db, ids);
  ctx.freshness.push({ section, text: freshnessText(ctx.input.nowMs, rows) });
  const connected = rows.some((r) => r.connected);
  if (!connected) {
    addGap(
      ctx,
      "missing_connector",
      `No ${section.toLowerCase()} source is connected (${ids.join(", ")}).`,
      `Run \`nimbus connector auth ${ids[0] ?? ""}\` to register and sync.`,
    );
  }
  return connected;
}

export function notConnected(section: BriefingSectionBlock["section"], title: string): SectionOut {
  return {
    block: {
      section,
      title,
      rows: [],
      notes: [],
      emptyText: "No source is connected for this section (see Gaps).",
    },
    counts: {},
  };
}
