import type { Database } from "bun:sqlite";
import { appendEgressEntry } from "./egress-ledger.ts";
import { redactEgressSummary } from "./egress-record.ts";

/** Infracost's one pricing host (the CLI's default `pricing.api.infracost.io`). */
export const IAC_COST_DESTINATION = "pricing.api.infracost.io";

/** What one run sends, stated as facts about the run, never its content. */
export const IAC_COST_EGRESS_SUMMARY =
  "price lookups for scrubbed plan resources; one run event (CLI version, OS, resource-type and unpriced-component counts)";

/**
 * The sole append site for `iac_cost` egress rows (I29, `iac_cost` class; static D22 confinement).
 *
 * Called by `connectors/lazy-mesh/iac-cost-runner.ts` BEFORE it spawns the sandboxed `infracost`
 * child, after every local refusal (scrub, binary, key, confinement) has passed, so a refused run
 * appends nothing. Throwing here aborts the run: fail-closed, no row means no spawn. `source_id` is
 * the run id; the summary is fixed text, never plan content.
 */
export function recordIacCostEgress(
  db: Database,
  args: { readonly runId: string; readonly now: number },
): { rowHash: string } {
  return appendEgressEntry(db, {
    timestamp: args.now,
    sourceType: "iac_cost",
    sourceId: args.runId,
    destination: IAC_COST_DESTINATION,
    method: "infracost.breakdown",
    payloadSummary: redactEgressSummary({
      method: "infracost.breakdown",
      summary: IAC_COST_EGRESS_SUMMARY,
    }),
    hitlStatus: "not_required",
    resultStatus: "authorized",
  });
}
