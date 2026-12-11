import { DEFAULT_COST_AWS_CONFIG, type NimbusCostAwsConfig } from "../config/cost-aws-toml.ts";
import {
  DEFAULT_COST_AZURE_CONFIG,
  type NimbusCostAzureConfig,
} from "../config/cost-azure-toml.ts";
import {
  DEFAULT_COST_BIGQUERY_CONFIG,
  type NimbusCostBigqueryConfig,
} from "../config/cost-bigquery-toml.ts";
import {
  DEFAULT_COST_BITBUCKET_CONFIG,
  type NimbusCostBitbucketConfig,
} from "../config/cost-bitbucket-toml.ts";
import type { NimbusCostClimatiqConfig } from "../config/cost-climatiq-toml.ts";
import {
  DEFAULT_COST_DATABRICKS_CONFIG,
  type NimbusCostDatabricksConfig,
} from "../config/cost-databricks-toml.ts";
import { DEFAULT_COST_GCP_CONFIG, type NimbusCostGcpConfig } from "../config/cost-gcp-toml.ts";
import {
  DEFAULT_COST_GITLAB_CONFIG,
  type NimbusCostGitlabConfig,
} from "../config/cost-gitlab-toml.ts";
import {
  DEFAULT_COST_JENKINS_CONFIG,
  type NimbusCostJenkinsConfig,
} from "../config/cost-jenkins-toml.ts";
import {
  DEFAULT_COST_SNOWFLAKE_CONFIG,
  type NimbusCostSnowflakeConfig,
} from "../config/cost-snowflake-toml.ts";
import type { Syncable } from "../sync/types.ts";
import { createAnthropicCostSyncable } from "./anthropic-cost-sync.ts";
import { createAwsBillingCostSyncable } from "./aws-billing-cost-sync.ts";
import { createAzureBillingCostSyncable } from "./azure-billing-cost-sync.ts";
import { createBigqueryJobsSyncable } from "./bigquery-jobs-sync.ts";
import { createBitbucketCostSyncable } from "./bitbucket-cost-sync.ts";
import { createCcfSyncable } from "./ccf-sync.ts";
import { createClimatiqSyncable } from "./climatiq-sync.ts";
import { createCloudhealthSyncable } from "./cloudhealth-sync.ts";
import { createDatabricksUsageSyncable } from "./databricks-usage-sync.ts";
import { createFlexeraSyncable } from "./flexera-sync.ts";
import { createGcpBillingCostSyncable } from "./gcp-billing-cost-sync.ts";
import { createGithubBillingCostSyncable } from "./github-billing-cost-sync.ts";
import { createGitlabCostSyncable } from "./gitlab-cost-sync.ts";
import { createJenkinsCostSyncable } from "./jenkins-cost-sync.ts";
import { createK8sCostSyncable } from "./k8s-cost-sync.ts";
import { createOpenaiCostSyncable } from "./openai-cost-sync.ts";
import { createSnowflakeUsageSyncable } from "./snowflake-usage-sync.ts";
import { createVantageSyncable } from "./vantage-sync.ts";

/** What the FinOps syncables read per sync; an absent member means its default. */
export type FinopsSyncOptions = {
  /** `[finops] max_series`. */
  readonly maxSeries?: () => number;
  /** `[cost.github] orgs` (Phase 7 slice 5); absent or empty means no GitHub billing sync. */
  readonly githubOrgs?: () => readonly string[];
  /** `[cost.gitlab]` (Phase 7 slice 8); absent or no groups means no GitLab compute-minute sync. */
  readonly gitlab?: () => NimbusCostGitlabConfig | null;
  /** `[cost.bitbucket]` (Phase 7 slice 9); absent or no workspaces means no Bitbucket Pipelines sync. */
  readonly bitbucket?: () => NimbusCostBitbucketConfig | null;
  /** `[cost.jenkins]` (slice 10); absent or no table means no Jenkins build-minute sync. */
  readonly jenkins?: () => NimbusCostJenkinsConfig | null;
  /** `[cost.aws]` (slice 11a); absent or no export means no AWS cost sync. */
  readonly aws?: () => NimbusCostAwsConfig | null;
  /** `[cost.azure]` (slice 12a); absent or no export means no Azure cost sync. */
  readonly azure?: () => NimbusCostAzureConfig | null;
  /** `[cost.gcp]` (slice 13); absent or no export_table means no GCP cost sync. */
  readonly gcp?: () => NimbusCostGcpConfig | null;
  /** `[cost.bigquery]` (Phase 8 S4a); absent or no projects means no BigQuery job attribution. */
  readonly bigquery?: () => NimbusCostBigqueryConfig | null;
  /** `[cost.snowflake]` (Phase 8 S4b); absent or no warehouse means no Snowflake usage attribution. */
  readonly snowflake?: () => NimbusCostSnowflakeConfig | null;
  /** `[cost.databricks]` (Phase 8 S4c); absent or no warehouse_id means no Databricks usage attribution. */
  readonly databricks?: () => NimbusCostDatabricksConfig | null;
  /** `[cost.climatiq]` (Phase 8 S5a-2); absent means the defaults. */
  readonly climatiq?: () => NimbusCostClimatiqConfig | null;
};

/**
 * Registers the FinOps syncables: Vantage, then OpenCost and Kubecost (Phase 10), then GitHub billing usage
 * (Phase 7 slice 5), then OpenAI and Anthropic organization costs (slice 6). Then GitLab compute minutes (slice 8) and Bitbucket Pipelines minutes (slice 9). Each source runs on its own timer and fails on its own: an unconfigured one is skipped by
 * the scheduler's configured check.
 */
export function registerFinopsSyncables(
  scheduler: { register(syncable: Syncable): void },
  finops: FinopsSyncOptions | undefined,
): void {
  const maxSeries = finops?.maxSeries;
  const options = maxSeries === undefined ? {} : { maxSeries };
  scheduler.register(createVantageSyncable(options));
  scheduler.register(createK8sCostSyncable("opencost", options));
  scheduler.register(createK8sCostSyncable("kubecost", options));
  scheduler.register(
    createGithubBillingCostSyncable({ githubOrgs: finops?.githubOrgs ?? (() => []) }),
  );
  scheduler.register(createOpenaiCostSyncable());
  scheduler.register(createAnthropicCostSyncable());
  // Phase 8 S5a-4: CloudHealth's daily AWS cost report (a cost platform; the view's overlap rule applies).
  scheduler.register(createCloudhealthSyncable());
  // Phase 8 S5a-4b: Flexera One's cost data (a cost platform; the view's overlap rule applies).
  scheduler.register(createFlexeraSyncable());
  // Phase 8 S5a-1: a self-hosted Cloud Carbon Footprint's estimates (carbon lines; never in a cost view).
  scheduler.register(createCcfSyncable());
  // Phase 8 S5a-2: Climatiq estimates over the owner's own spend (carbon lines; never in a cost view).
  scheduler.register(
    createClimatiqSyncable(finops?.climatiq === undefined ? {} : { config: finops.climatiq }),
  );
  scheduler.register(
    createGitlabCostSyncable({ gitlab: finops?.gitlab ?? (() => DEFAULT_COST_GITLAB_CONFIG) }),
  );
  scheduler.register(
    createBitbucketCostSyncable({
      bitbucket: finops?.bitbucket ?? (() => DEFAULT_COST_BITBUCKET_CONFIG),
    }),
  );
  scheduler.register(
    createJenkinsCostSyncable({ jenkins: finops?.jenkins ?? (() => DEFAULT_COST_JENKINS_CONFIG) }),
  );
  scheduler.register(
    createAwsBillingCostSyncable({ aws: finops?.aws ?? (() => DEFAULT_COST_AWS_CONFIG) }),
  );
  scheduler.register(
    createAzureBillingCostSyncable({ azure: finops?.azure ?? (() => DEFAULT_COST_AZURE_CONFIG) }),
  );
  scheduler.register(
    createGcpBillingCostSyncable({ gcp: finops?.gcp ?? (() => DEFAULT_COST_GCP_CONFIG) }),
  );
  scheduler.register(
    createBigqueryJobsSyncable({
      bigquery: finops?.bigquery ?? (() => DEFAULT_COST_BIGQUERY_CONFIG),
    }),
  );
  scheduler.register(
    createSnowflakeUsageSyncable({
      snowflake: finops?.snowflake ?? (() => DEFAULT_COST_SNOWFLAKE_CONFIG),
    }),
  );
  scheduler.register(
    createDatabricksUsageSyncable({
      databricks: finops?.databricks ?? (() => DEFAULT_COST_DATABRICKS_CONFIG),
    }),
  );
}
