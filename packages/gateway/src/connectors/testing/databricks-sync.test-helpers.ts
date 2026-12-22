// ---------------------------------------------------------------------------
// Fixture helpers
// ---------------------------------------------------------------------------

export function makeJobsResponse(
  jobs: unknown[],
  opts: { hasMore?: boolean; nextPageToken?: string } = {},
): string {
  return JSON.stringify({
    jobs,
    has_more: opts.hasMore ?? false,
    next_page_token: opts.nextPageToken ?? "",
  });
}

export function makeRunsResponse(runs: unknown[]): string {
  return JSON.stringify({ runs });
}

/** Minimal valid job fixture */
export const FULL_JOB = {
  job_id: 1,
  creator_user_name: "alice@example.com",
  created_time: 1_700_000_000_000,
  settings: {
    name: "ETL Job",
    format: "MULTI_TASK",
    schedule: { quartz_cron_expression: "0 0 * * *" },
  },
};

/** Minimal valid run fixture for job_id 1 */
export const FULL_RUN = {
  job_id: 1,
  run_id: 42,
  start_time: 1_700_000_100_000,
  run_duration: 5000,
  execution_duration: 4000,
  creator_user_name: "alice@example.com",
  state: { life_cycle_state: "TERMINATED", result_state: "SUCCESS" },
  cluster_instance: { cluster_id: "cluster-abc" },
};

export const MCP_NOOP = async (): Promise<void> => {};
