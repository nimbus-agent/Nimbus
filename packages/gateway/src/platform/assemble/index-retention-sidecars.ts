import type { Database } from "bun:sqlite";
import type { Logger } from "pino";
import { loadNimbusIndexFromConfigDir } from "../../config/index-toml.ts";
import { loadNimbusOrchestrationFromConfigDir } from "../../config/orchestration-toml.ts";
import { startIdentityEventRetention } from "../../identity-events/store.ts";
import { startItemHistoryRetention } from "../../index/item-history-retention.ts";
import { startOrchestrationRunRetention } from "../../index/orchestration-run-retention.ts";
import type { PlatformPaths } from "../paths.ts";

/**
 * The prunes of the local index's own tables and rows. The daily ones each read their config on every tick so an edit
 * applies without a restart, each a batched pass that yields and never runs inside a sync:
 *   - `item_history` (Phase 10 IC1, `[index] history_retention_days`; the schema history beside it, V108, `[index] schema_history_retention_days`);
 *   - dbt Cloud test results (`dbt` `data_quality_test` rows, `[index] dbt_test_retention_days`), on the same tick;
 *   - orchestration run rows `airflow:dag_run`, `dagster:job_run`, `prefect:flow_run`
 *     (`[orchestration] run_retention_days`; the DAG, job and deployment rows are never touched).
 * Every hour, with nothing to configure: Okta's events older than 90 days (I73 (c)).
 */
export function startIndexRetentionSidecars(args: {
  readonly db: Database;
  readonly paths: PlatformPaths;
  readonly sidecarStops: Array<() => void>;
  readonly logger: Pick<Logger, "warn">;
}): void {
  const { db, paths, sidecarStops, logger } = args;
  const indexCfg = () => loadNimbusIndexFromConfigDir(paths.configDir);
  const itemHistory = startItemHistoryRetention(db, {
    retentionDays: () => indexCfg().historyRetentionDays,
    schemaRetentionDays: () => indexCfg().schemaHistoryRetentionDays,
    dbtTestRetentionDays: () => indexCfg().dbtTestRetentionDays,
  });
  sidecarStops.push(() => itemHistory.stop());
  const runs = startOrchestrationRunRetention(db, {
    retentionDays: () => loadNimbusOrchestrationFromConfigDir(paths.configDir).runRetentionDays,
  });
  sidecarStops.push(() => runs.stop());
  sidecarStops.push(
    startIdentityEventRetention(db, (err) => {
      logger.warn({ err }, "the pass that deletes old Okta events failed");
    }),
  );
}
