import type { Database } from "bun:sqlite";
import { loadNimbusIndexFromConfigDir } from "../../config/index-toml.ts";
import { loadNimbusOrchestrationFromConfigDir } from "../../config/orchestration-toml.ts";
import { startSyncLogRetention } from "../../db/sync-log-retention.ts";
import { startItemHistoryRetention } from "../../index/item-history-retention.ts";
import { startOrchestrationRunRetention } from "../../index/orchestration-run-retention.ts";
import { startLogFileRetention } from "../log-file-retention.ts";
import type { PlatformPaths } from "../paths.ts";

/**
 * The daily prunes of the local index's own tables and rows, each reading its config on every tick so an edit
 * applies without a restart, each a batched pass that yields and never runs inside a sync:
 *   - `item_history` (Phase 10 IC1, `[index] history_retention_days`; the schema history beside it, V108, `[index] schema_history_retention_days`);
 *   - dbt Cloud test results (`dbt` `data_quality_test` rows, `[index] dbt_test_retention_days`), on the same tick;
 *   - orchestration run rows `airflow:dag_run`, `dagster:job_run`, `prefect:flow_run`
 *     (`[orchestration] run_retention_days`; the DAG, job and deployment rows are never touched);
 *   - the two sync logs, `sync_telemetry` and `connector_health_history`: a fixed 30 days, no setting, and the
 *     newest rows of every connector are kept at any age (`db/sync-log-retention.ts`).
 * The daily log files of the gateway and the CLI go after 30 days too (`log-file-retention.ts`).
 */
export function startIndexRetentionSidecars(args: {
  readonly db: Database;
  readonly paths: PlatformPaths;
  readonly sidecarStops: Array<() => void>;
}): void {
  const { db, paths, sidecarStops } = args;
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
  const syncLogs = startSyncLogRetention(db);
  sidecarStops.push(() => syncLogs.stop());
  sidecarStops.push(startLogFileRetention(paths.logDir));
}
