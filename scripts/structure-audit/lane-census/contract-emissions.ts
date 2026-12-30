import { CI_RUN_EMITTED_KEYS } from "../../../packages/gateway/src/connectors/ci-run-meta.ts";
import { ALERT_ITEM_KEYS } from "../../../packages/gateway/src/connectors/monitoring/alert-item.ts";
import { MONITORING_SERVICES } from "../../../packages/gateway/src/connectors/monitoring/monitoring-services.ts";
import { PR_EMITTED_KEYS } from "../../../packages/gateway/src/connectors/pr-meta.ts";
import { WORK_ITEM_EMITTED_KEYS } from "../../../packages/gateway/src/trackers/work-item.ts";
import type { WriterEmission } from "./writer-emissions.ts";

/**
 * Spec §5.2: the A1 emitted-keys tables are DATA the census trusts as writer emissions for their
 * `(service, type)` — `lane-contract-drift.test.ts` drives every real mapper and fails when a table
 * and the code disagree, which is what makes trusting them sound. Without this the census cannot
 * see a key written through `buildCiRunMetadata`/`buildPrMetadata`/`workItemMetadata` and reports
 * every contract read as dead. `work-item.test.ts` is the drift test for the ticket table, `alert-item.test.ts`
 * for the monitoring alerts, whose item gets its service as a parameter.
 * `line: 0` marks a table row, not a call site.
 */
const SOURCES = [
  {
    file: "packages/gateway/src/connectors/ci-run-meta.ts",
    itemType: "ci_run",
    table: CI_RUN_EMITTED_KEYS,
  },
  { file: "packages/gateway/src/connectors/pr-meta.ts", itemType: "pr", table: PR_EMITTED_KEYS },
  {
    file: "packages/gateway/src/trackers/work-item.ts",
    itemType: "issue",
    table: WORK_ITEM_EMITTED_KEYS,
  },
  {
    file: "packages/gateway/src/connectors/monitoring/alert-item.ts",
    itemType: "alert",
    table: Object.fromEntries([...MONITORING_SERVICES].map((s) => [s, ALERT_ITEM_KEYS])),
  },
] as const;

export function contractEmissions(): readonly WriterEmission[] {
  const out: WriterEmission[] = [];
  for (const src of SOURCES) {
    for (const [service, keys] of Object.entries(src.table) as [string, ReadonlySet<string>][]) {
      out.push({
        service,
        itemType: src.itemType,
        metadataKeys: [...keys].sort(),
        file: src.file,
        line: 0,
      });
    }
  }
  return out;
}
