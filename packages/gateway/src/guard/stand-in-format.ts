/** The identifier kinds an agent sees a stand-in for (text runs are never replaced). */
export type StandInKind = "email" | "phone" | "name";

/** A stand-in as `formatStandIn` writes it; numbered per kind within one masked value. */
export const STAND_IN_RE = /<customer-(email|phone|name)-\d+>/;

export function formatStandIn(kind: StandInKind, n: number): string {
  return `<customer-${kind}-${n}>`;
}
