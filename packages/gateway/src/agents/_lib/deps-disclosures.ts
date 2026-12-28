// The deps-update brief's preamble disclosures (U9, I31): the PR cap, how the upstream issues were read, that only a
// local model may rewrite the verdict (U0), and what a score means. The renderer and `brief-contract.ts` both call
// `depsUpdateDisclosures`, so the guard can neither require a sentence the brief never rendered nor miss one it did.
// Each line is fixed text plus counts: no untrusted string, so nothing here needs hardening.

import type { Disclosure } from "./brief-disclosures.ts";
import {
  DEPS_PR_CAP,
  DEPS_UPSTREAM_MAX_CALLS,
  type DepsUpdateBrief,
  type DepsUpstreamMode,
} from "./deps-types.ts";

const preamble = (text: string, anchor: string): Disclosure => ({
  scope: { kind: "preamble" },
  line: `_${text}_`,
  anchors: [anchor],
});

export const DEPS_CAP_ANCHOR = `At most ${DEPS_PR_CAP} open dependency-bot PRs are assessed per brief`;
export const DEPS_LOCAL_ONLY_ANCHOR = "Only a local model may rewrite this brief's verdict";
export const DEPS_SCORE_ANCHOR =
  "less than half of the factor weight is known, the score is unknown";

/** The upstream-status sentence per mode; each is also its own anchor. */
export const DEPS_UPSTREAM_STATUS: Readonly<Record<DepsUpstreamMode, string>> = {
  live: `Upstream issues: at most ${DEPS_UPSTREAM_MAX_CALLS} GitHub issue searches on github.com, one per source repository and target version; titles only.`,
  offline: "Upstream issues: not read (--offline); no request left this machine.",
  demo: "Upstream issues: not read; a demo gateway makes no request.",
  unavailable: "Upstream issues: not read; the upstream reader is not available on this gateway.",
};

export function depsUpdateDisclosures(
  brief: Pick<DepsUpdateBrief, "scope" | "upstreamMode">,
): readonly Disclosure[] {
  const { matched, assessed } = brief.scope;
  const status = DEPS_UPSTREAM_STATUS[brief.upstreamMode];
  const capLine = `${DEPS_CAP_ANCHOR}: ${String(matched)} matched, ${String(assessed)} assessed.`;
  return [
    // The whole sentence is the anchor, counts included: a rewrite may not change how many PRs were assessed.
    preamble(capLine, capLine),
    preamble(status, status),
    preamble(
      `${DEPS_LOCAL_ONLY_ANCHOR}; with none, this is the deterministic render.`,
      DEPS_LOCAL_ONLY_ANCHOR,
    ),
    preamble(
      `A score runs from 0 to 1 over the factors that are known; when ${DEPS_SCORE_ANCHOR}, never low.`,
      DEPS_SCORE_ANCHOR,
    ),
  ];
}
