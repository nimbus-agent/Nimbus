// The posture brief's interleaved disclosures (I31): everything that kept a finding from being read stands above
// `## Summary`, where a rewrite cannot reach it. The renderer and `brief-contract.ts` both call `postureDisclosures`.

import type { Disclosure } from "./brief-disclosures.ts";
import type { PostureBrief, PostureSource, PostureSourceState } from "./posture-types.ts";
import { isoDay, plural } from "./render/_shared.ts";

export const POSTURE_SOURCE_LABELS: Readonly<Record<PostureSource, string>> = {
  wiz: "Wiz",
  kubernetes: "Kubernetes",
  trivy: "Trivy",
};

const STATE_TEXT: Readonly<Record<Exclude<PostureSourceState, "ok">, string>> = {
  off: "is switched off",
  not_connected: "is not connected",
  paused: "is paused",
  unauthenticated: "was refused at its last sync (sign in again)",
  never_synced: "has not finished a sync yet",
  failing: "failed at its last sync",
};

function sourceLine(s: PostureBrief["coverage"]["sources"][number]): string | null {
  if (s.state === "ok") return null;
  const what =
    s.lastSyncMs === null
      ? "its findings are absent"
      : `its findings are from ${isoDay(s.lastSyncMs)} or older, or absent`;
  return `${POSTURE_SOURCE_LABELS[s.source]} ${STATE_TEXT[s.state]}: ${what}.`;
}

function wizWalkLine(walk: PostureBrief["coverage"]["wizOpenWalk"]): string | null {
  if (walk === "cut") {
    return "Wiz has more open issues than one sync reads: some are absent.";
  }
  return walk === "unknown"
    ? "It is not known whether the last Wiz sync read every open issue: some may be absent."
    : null;
}

export function postureDisclosures(b: Pick<PostureBrief, "coverage">): readonly Disclosure[] {
  const c = b.coverage;
  const noRepo = c.reposWithoutFindings.length;
  const lines = [
    ...c.sources.map(sourceLine),
    wizWalkLine(c.wizOpenWalk),
    c.wizUnplaced === 0
      ? null
      : `${String(c.wizUnplaced)} open Wiz ${plural(c.wizUnplaced, "finding")} carry no ${c.wizUnplacedLack}, so they may belong here and are not shown.`,
    c.uncheckedWorkloads === 0
      ? null
      : `${String(c.uncheckedWorkloads)} ${plural(c.uncheckedWorkloads, "workload")} were indexed without their security checks and are not judged.`,
    noRepo === 0
      ? null
      : `${String(noRepo)} ${noRepo === 1 ? "repository has" : "repositories have"} no Trivy finding in any state: not scanned and clean look the same.`,
  ];
  return lines
    .filter((l) => l !== null)
    .map((l) => ({ scope: { kind: "preamble" }, line: `_${l}_`, anchors: [l] }));
}
