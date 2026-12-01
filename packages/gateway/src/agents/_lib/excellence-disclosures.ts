// Phase 8 S6: the lines of the excellence brief a synthesis must not drop (I31) — the lanes that
// could not be computed, every DORA gap (beside a measured value too), a half of recent change that
// was not measured, and every flag provider that is not synced. One builder, called by the renderer
// (which emits exactly these lines) and by `brief-contract.ts` (which requires their anchors), so the
// guard can neither require a line the brief never rendered nor miss one it did.

import type { Disclosure } from "./brief-disclosures.ts";
import type { DoraMetricRow, ExcellenceBrief } from "./excellence-types.ts";

export const EXCELLENCE_SECTIONS = {
  change: "Recent change",
  dora: "DORA",
  flags: "Flags",
  incidents: "Incidents",
} as const;

type LaneKey = "change" | "dora" | "flags" | "incidents";

const LANE_LABEL: Readonly<Record<LaneKey, string>> = {
  change: "recent change",
  dora: "DORA",
  flags: "flags",
  incidents: "incidents",
};

function num(n: number): string {
  return Number.isInteger(n) ? String(n) : String(Math.round(n * 100) / 100);
}

/** One DORA metric line, value and gap together (a measured value can carry a gap). */
export function doraMetricText(m: DoraMetricRow): string {
  if (m.value === null) return `${m.name}: not measured (${m.gap ?? "no data"})`;
  const v = `${m.name}: ${num(m.value)} ${m.unit}`;
  return m.gap === null ? v : `${v} (${m.gap})`;
}

export function laneFailureText(lane: LaneKey, reason: string): string {
  return `${LANE_LABEL[lane]} could not be computed: ${reason}`;
}

export function excellenceDisclosures(b: ExcellenceBrief): readonly Disclosure[] {
  const out: Disclosure[] = [];
  for (const lane of ["change", "dora", "flags", "incidents"] as const) {
    const l = b[lane];
    if (!l.ok) {
      const text = laneFailureText(lane, l.reason);
      out.push({ scope: { kind: "preamble" }, line: `_${text}_`, anchors: [text] });
    }
  }
  if (b.change.ok) {
    for (const r of b.change.value.rows) {
      if (r.kind !== "active") continue;
      for (const [what, gap, v] of [
        ["merged PRs", r.prGap, r.prs],
        ["deploys", r.deployGap, r.deploys],
      ] as const) {
        if (v === null) {
          const text = `${what} not measured (${gap ?? "no data"})`;
          out.push({
            scope: { kind: "section", heading: EXCELLENCE_SECTIONS.change },
            line: text,
            anchors: [text],
          });
        }
      }
    }
  }
  if (b.dora.ok) {
    for (const s of b.dora.value) {
      for (const m of s.metrics) {
        if (m.gap === null) continue;
        const text = doraMetricText(m);
        out.push({
          scope: { kind: "section", heading: EXCELLENCE_SECTIONS.dora },
          line: text,
          anchors: [text],
        });
      }
    }
  }
  if (b.flags.ok && b.flags.value.kind === "counts") {
    for (const p of b.flags.value.unsynced) {
      const text = `${p} not synced`;
      out.push({
        scope: { kind: "section", heading: EXCELLENCE_SECTIONS.flags },
        line: text,
        anchors: [text],
      });
    }
  }
  return out;
}
