/** Which open proposal a push carries. A fixed order, not a score: an application rolled back here before comes first. */

import type { ProposalEvidence } from "./proposals.ts";

type Pushable = {
  readonly kind: string;
  readonly evidence: Pick<ProposalEvidence, "ranBefore"> | null;
};

const KINDS: readonly string[] = ["rollback_deploy", "repeat_last", "acknowledge", "close"];

function pushRank(p: Pushable): number {
  if (p.evidence?.ranBefore === true) return -1;
  const at = KINDS.indexOf(p.kind);
  return at === -1 ? KINDS.length : at;
}

/** Of two alike, the first in the list. */
export function firstToPush<P extends Pushable>(open: readonly P[]): P | undefined {
  return open.toSorted((a, b) => pushRank(a) - pushRank(b))[0];
}

/** What a push says about why: the reasons, and that it ran here before. */
export function whyOf(
  evidence: ProposalEvidence | null,
): Pick<ProposalEvidence, "reasons" | "ranBefore"> {
  return {
    ...(evidence?.reasons === undefined ? {} : { reasons: evidence.reasons }),
    ...(evidence?.ranBefore === true ? { ranBefore: true } : {}),
  };
}
