import type { Database } from "bun:sqlite";
import { appendEgressEntry } from "./egress-ledger.ts";
import { redactEgressSummary } from "./egress-record.ts";

/**
 * The sole append site for `clip_fetch` egress rows (I29, `clip_fetch` class; static D22 confinement).
 *
 * Called by `clips/pdf/pdf-fetch.ts` BEFORE each hop of a PDF download, including a hop it is about
 * to refuse (`status: "blocked"`). Throwing here aborts the download: fail-closed, no row means no
 * request. `source_id` is the paired token's label; `destination` is `host[:port]`, never a URL; the
 * summary is fixed-shape text (hop number and whether the host was owner-listed), never content.
 */
export function recordClipFetchEgress(
  db: Database,
  args: {
    readonly label: string;
    readonly destination: string;
    readonly hop: number;
    readonly listed: boolean;
    readonly status: "authorized" | "blocked";
    readonly now: number;
  },
): { rowHash: string } {
  return appendEgressEntry(db, {
    timestamp: args.now,
    sourceType: "clip_fetch",
    sourceId: args.label,
    destination: args.destination,
    method: "clip.pdf.fetch",
    payloadSummary: redactEgressSummary({
      method: "clip.pdf.fetch",
      summary: `hop ${args.hop} ${args.listed ? "listed" : "public"}`,
    }),
    hitlStatus: "not_required",
    resultStatus: args.status,
  });
}
