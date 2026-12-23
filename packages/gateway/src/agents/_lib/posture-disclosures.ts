// The posture brief's interleaved disclosures (I31): everything that kept a finding from being read stands above
// `## Summary`, where a rewrite cannot reach it. The renderer and `brief-contract.ts` both call `postureDisclosures`.

import type { Disclosure } from "./brief-disclosures.ts";
import type { PostureBrief, PostureSource, PostureSourceState } from "./posture-types.ts";

export const POSTURE_SOURCE_LABELS: Readonly<Record<PostureSource, string>> = {
  wiz: "Wiz",
  kubernetes: "Kubernetes",
  trivy: "Trivy",
};

/** Why a source could not be read, after its name. */
export const SOURCE_STATE_TEXT: Readonly<Record<Exclude<PostureSourceState, "ok">, string>> = {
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
      : `its findings are from ${new Date(s.lastSyncMs).toISOString().slice(0, 10)} or older, or absent`;
  return `${POSTURE_SOURCE_LABELS[s.source]} ${SOURCE_STATE_TEXT[s.state]}: ${what}.`;
}

function wizWalkLine(walk: PostureBrief["coverage"]["wizOpenWalk"]): string | null {
  if (walk === "cut") {
    return "Wiz has more open issues than one sync reads: some are absent.";
  }
  return walk === "unknown"
    ? "It is not known whether the last Wiz sync read every open issue: some may be absent."
    : null;
}

/** `one` or `many` with the count before it, or no line for none. */
function counted(n: number, one: string, many: string): string | null {
  if (n === 0) return null;
  return n === 1 ? `1 ${one}` : `${String(n)} ${many}`;
}

export function postureDisclosures(b: Pick<PostureBrief, "coverage">): readonly Disclosure[] {
  const c = b.coverage;
  const lack = c.wizUnplacedLack;
  const lines = [
    ...c.sources.map(sourceLine),
    wizWalkLine(c.wizOpenWalk),
    counted(
      c.wizUnplaced,
      `open Wiz finding has no ${lack}, so it may belong here and is not shown.`,
      `open Wiz findings have no ${lack}, so they may belong here and are not shown.`,
    ),
    counted(
      c.uncheckedWorkloads,
      "workload was indexed without its security checks and is not judged.",
      "workloads were indexed without their security checks and are not judged.",
    ),
    counted(
      c.reposWithoutFindings.length,
      "repository has no Trivy finding in any state: not scanned and clean look the same.",
      "repositories have no Trivy finding in any state: not scanned and clean look the same.",
    ),
  ];
  return lines
    .filter((l) => l !== null)
    .map((l) => ({ scope: { kind: "preamble" }, line: `_${l}_`, anchors: [l] }));
}
