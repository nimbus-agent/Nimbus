// The morning briefing's `flags` section (Phase 8 S2a): stale feature flags, by the rule in
// `flags/stale-flags.ts` (owner ruling P8-6). Built in, not a watcher: a watcher fires when an item
// changes, and a flag goes stale by NOT changing. Every flag the rule could not judge is counted in
// a note, so an empty list never reads as "nothing is stale" when something was not looked at.

import { buildFlagsReport, selectFlagRows } from "../../flags/stale-flags.ts";
import {
  type Ctx,
  link,
  moreNote,
  notConnected,
  plain,
  type SectionOut,
  sourceCheck,
  txt,
} from "./briefing-section-kit.ts";
import { SECTION_SERVICES } from "./briefing-sources.ts";
import type { BriefingRow } from "./briefing-types.ts";

export const FLAGS_CAP = 10;

function unjudgedNotes(
  cannotJudge: Readonly<Record<string, number>>,
  unverifiable: number,
): string[] {
  const notes: string[] = [];
  const cannot = Object.values(cannotJudge).reduce((a, b) => a + b, 0);
  if (cannot > 0) {
    notes.push(
      `${String(cannot)} Flagsmith/Split flag(s) could not be judged: their per-environment state is not indexed yet.`,
    );
  }
  if (unverifiable > 0) {
    notes.push(`${String(unverifiable)} flag(s) have no change time and were not judged.`);
  }
  return notes;
}

export function flagsSection(ctx: Ctx): SectionOut {
  if (!sourceCheck(ctx, "Flags", SECTION_SERVICES.flags))
    return notConnected("flags", "Stale flags");
  const { db, nowMs, staleAfterDays } = ctx.input;
  const report = buildFlagsReport(selectFlagRows(db, {}), nowMs, staleAfterDays);
  const rows: BriefingRow[] = report.stale
    .slice(0, FLAGS_CAP)
    .map((f) => [
      link(f.title, f.url),
      txt(" - "),
      txt(f.rules.join(", ")),
      txt(" ("),
      plain(f.service),
      txt(")"),
    ]);
  const notes = [
    ...moreNote(report.stale.length, FLAGS_CAP),
    ...unjudgedNotes(report.cannotJudge, report.unverifiable),
  ];
  const nothingUnjudged = notes.length === 0;
  return {
    block: {
      section: "flags",
      title: "Stale flags",
      rows,
      notes,
      emptyText: report.stale.length === 0 && nothingUnjudged ? "No stale flags." : null,
    },
    counts: { staleFlags: report.stale.length },
  };
}
