import type { Database } from "bun:sqlite";
import { appendEgressEntry } from "./egress-ledger.ts";
import { redactEgressSummary } from "./egress-record.ts";

/** The ledger destination: the connector's service id (it is in `LOCAL_ONLY_SYNC_SERVICES`). */
export const TRIVY_EGRESS_DESTINATION = "trivy";
export const TRIVY_DB_DOWNLOAD_METHOD = "trivy.db.download";

/** What one download fetches, stated as facts, never a path or a host the child reported. */
export const TRIVY_DB_EGRESS_SUMMARY =
  "trivy-db from mirror.gcr.io/aquasec, fallback ghcr.io/aquasecurity";

/**
 * The sole append site for Trivy's database-download rows (I29, `sync` class; static D22 (trivy)).
 *
 * Called by `connectors/lazy-mesh/trivy-runner.ts` immediately BEFORE it spawns each download
 * child, after every local refusal (offline, not due, binary, confinement, free space) has passed,
 * so a database that is not due, or an attempt that is never spawned, appends nothing. One row per
 * spawned attempt: the ghcr.io retry is a second row. Throwing here aborts that attempt
 * (fail-closed: no row, no spawn). `source_id` is the attempt's run id; the summary is fixed text.
 * The scan child has no network and no row; `trivy` is local-only for the scheduler's `sync.run`.
 */
export function recordTrivyDbEgress(
  db: Database,
  args: { readonly runId: string; readonly now: number },
): { rowHash: string } {
  return appendEgressEntry(db, {
    timestamp: args.now,
    sourceType: "sync",
    sourceId: args.runId,
    destination: TRIVY_EGRESS_DESTINATION,
    method: TRIVY_DB_DOWNLOAD_METHOD,
    payloadSummary: redactEgressSummary({
      method: TRIVY_DB_DOWNLOAD_METHOD,
      summary: TRIVY_DB_EGRESS_SUMMARY,
    }),
    hitlStatus: "not_required",
    resultStatus: "authorized",
  });
}
