import type { Database } from "bun:sqlite";
import type { AzureDevopsConfig } from "../config/azure-devops-toml.ts";
import type { NimbusMondayToml } from "../config/monday-toml.ts";
import type { DiscordHistoryDays } from "../config/nimbus-toml-discord.ts";
import type { NimbusWorkdayToml } from "../config/nimbus-toml-workday.ts";
import type { StrictConfig } from "../config/strict-section.ts";
import { createAirflowSyncable } from "../connectors/airflow-sync.ts";
import { createArgocdSyncable } from "../connectors/argocd-sync.ts";
import { createAthenaSyncable } from "../connectors/athena-sync.ts";
import { createAwsSyncable } from "../connectors/aws-sync.ts";
import { createAzureDevopsSyncable } from "../connectors/azure-devops-sync.ts";
import { createAzureSyncable } from "../connectors/azure-sync.ts";
import { createBigquerySyncable } from "../connectors/bigquery-sync.ts";
import { createBitbucketSyncable } from "../connectors/bitbucket-sync.ts";
import { createBitriseSyncable } from "../connectors/bitrise-sync.ts";
import { createCanvaSyncable } from "../connectors/canva-sync.ts";
import { registerCatalogAndQualitySyncables } from "../connectors/catalog-syncables.ts";
import { createCircleciSyncable } from "../connectors/circleci-sync.ts";
import { createCloudLoggingSyncable } from "../connectors/cloud-logging-sync.ts";
import { createCloudwatchSyncable } from "../connectors/cloudwatch-sync.ts";
import { createCodemagicSyncable } from "../connectors/codemagic-sync.ts";
import { createConfluenceSyncable } from "../connectors/confluence-sync.ts";
import { createDagsterSyncable } from "../connectors/dagster-sync.ts";
import { createDatadogSyncable } from "../connectors/datadog-sync.ts";
import { createDependencytrackSyncable } from "../connectors/dependencytrack-sync.ts";
import { createDiscordSyncable } from "../connectors/discord-sync.ts";
import { createElasticsearchSyncable } from "../connectors/elasticsearch-sync.ts";
import { createFigmaSyncable } from "../connectors/figma-sync.ts";
import { type FinopsSyncOptions, registerFinopsSyncables } from "../connectors/finops-syncables.ts";
import { createFirebaseSyncable } from "../connectors/firebase-sync.ts";
import { registerFlagSyncables } from "../connectors/flag-syncables.ts";
import { createFluxSyncable } from "../connectors/flux-sync.ts";
import { createGcpSyncable } from "../connectors/gcp-sync.ts";
import { createGithubActionsSyncable } from "../connectors/github-actions-sync.ts";
import { createGithubSyncable } from "../connectors/github-sync.ts";
import { createGitlabSyncable } from "../connectors/gitlab-sync.ts";
import { createGmailSyncable } from "../connectors/gmail-sync.ts";
import { createGoogleCalendarSyncable } from "../connectors/google-calendar-sync.ts";
import { createGoogleDriveSyncable } from "../connectors/google-drive-sync.ts";
import { createGoogleMeetSyncable } from "../connectors/google-meet-sync.ts";
import { createGrafanaSyncable } from "../connectors/grafana-sync.ts";
import { createGreenhouseSyncable } from "../connectors/greenhouse-sync.ts";
import { createHubspotSyncable } from "../connectors/hubspot-sync.ts";
import { createIacSyncable } from "../connectors/iac-sync.ts";
import { createIntercomSyncable } from "../connectors/intercom-sync.ts";
import { createJenkinsSyncable } from "../connectors/jenkins-sync.ts";
import { createJiraSyncable } from "../connectors/jira-sync.ts";
import { createKubernetesSyncable } from "../connectors/kubernetes-sync.ts";
import { createLeverSyncable } from "../connectors/lever-sync.ts";
import { createLinearSyncable } from "../connectors/linear-sync.ts";
import { createMendeleySyncable } from "../connectors/mendeley-sync.ts";
import { createMercurySyncable } from "../connectors/mercury-sync.ts";
import { createMiroSyncable } from "../connectors/miro-sync.ts";
import { createMondaySyncable } from "../connectors/monday-sync.ts";
import { createNetlifySyncable } from "../connectors/netlify-sync.ts";
import { createNewrelicSyncable } from "../connectors/newrelic-sync.ts";
import { createNotionSyncable } from "../connectors/notion-sync.ts";
import { createOneDriveSyncable } from "../connectors/onedrive-sync.ts";
import { createOutlookSyncable } from "../connectors/outlook-sync.ts";
import { createPagerdutySyncable } from "../connectors/pagerduty-sync.ts";
import { createPipedriveSyncable } from "../connectors/pipedrive-sync.ts";
import { createPrefectSyncable } from "../connectors/prefect-sync.ts";
import { createRaindropSyncable } from "../connectors/raindrop-sync.ts";
import { createRampSyncable } from "../connectors/ramp-sync.ts";
import { createSagemakerSyncable } from "../connectors/sagemaker-sync.ts";
import { createSalesforceSyncable } from "../connectors/salesforce-sync.ts";
import { createSentrySyncable } from "../connectors/sentry-sync.ts";
import { createSlackSyncable } from "../connectors/slack-sync.ts";
import { createSnykSyncable } from "../connectors/snyk-sync.ts";
import { createSonarqubeSyncable } from "../connectors/sonarqube-sync.ts";
import { createStackOverflowSyncable } from "../connectors/stackoverflow-sync.ts";
import { createStripeSyncable } from "../connectors/stripe-sync.ts";
import { createTeamsSyncable } from "../connectors/teams-sync.ts";
import { createTestflightSyncable } from "../connectors/testflight-sync.ts";
import { createVercelSyncable } from "../connectors/vercel-sync.ts";
import { createVertexAiSyncable } from "../connectors/vertex-ai-sync.ts";
import { createWorkdaySyncable } from "../connectors/workday-sync.ts";
import { createZendeskSyncable } from "../connectors/zendesk-sync.ts";
import { createZoomSyncable } from "../connectors/zoom-sync.ts";
import { createZoteroSyncable } from "../connectors/zotero-sync.ts";
import type { SyncScheduler } from "../sync/scheduler.ts";
import { syncNeedsNoChild } from "../sync/types.ts";
import { registerDataPlatformSyncables } from "./assemble-sync-registrations-data-platform.ts";
import { registerLocalDataSyncables } from "./assemble-sync-registrations-local-data.ts";
import { registerMailSyncables } from "./assemble-sync-registrations-mail.ts";
import { registerSecuritySyncables } from "./assemble-sync-registrations-security.ts";

export type ConnectorMeshSyncableOptions = {
  /** For the one sync that stores no items (I73). */
  db: Database;
  pagerdutyMaxPagesPerSync: number;
  workdayConfig: NimbusWorkdayToml;
  /** `[connectors.discord] history_days`. */
  discordHistoryDays: DiscordHistoryDays;
  /** `[monday]`, read per sync; absent means the defaults. */
  mondayConfig?: () => NimbusMondayToml;
  /** `[azure_devops]`, read per sync. */
  azureDevopsConfig: () => StrictConfig<AzureDevopsConfig>;
  /** `[briefing] snapshot_interval_minutes`, read per sync (Phase 10 MB1); absent means 15. */
  briefingSnapshotIntervalMinutes?: () => number;
  /** `[finops] max_series`, read per sync (Phase 10 FO2); absent means 500. */
  finops?: FinopsSyncOptions;
  /** `[ci.service.*] feature_flags`, read per sync, for Unleash's bound-flag change times. */
  flagBindings?: Parameters<typeof registerFlagSyncables>[1];
};

export function registerConnectorMeshSyncables(
  syncScheduler: Pick<SyncScheduler, "register">,
  options: ConnectorMeshSyncableOptions,
): void {
  const snapshotInterval =
    options.briefingSnapshotIntervalMinutes === undefined
      ? {}
      : { snapshotIntervalMinutes: options.briefingSnapshotIntervalMinutes };
  syncScheduler.register(
    createGoogleDriveSyncable({
      ensureGoogleDriveRunning: syncNeedsNoChild,
    }),
  );
  syncScheduler.register(
    createGmailSyncable({
      ensureGoogleMcpRunning: syncNeedsNoChild,
    }),
  );
  syncScheduler.register(
    createGoogleMeetSyncable({
      ensureGoogleMcpRunning: syncNeedsNoChild,
    }),
  );
  // No mesh option: Calendar calls the REST API with its own token, so a 5-minute cadence never
  // keeps the Google MCP bundle spawned for a user who has only Calendar.
  syncScheduler.register(createGoogleCalendarSyncable());
  syncScheduler.register(
    createOneDriveSyncable({
      ensureMicrosoftMcpRunning: syncNeedsNoChild,
    }),
  );
  syncScheduler.register(
    createOutlookSyncable({
      ensureMicrosoftMcpRunning: syncNeedsNoChild,
    }),
  );
  syncScheduler.register(
    createGithubSyncable({
      ensureGithubMcpRunning: syncNeedsNoChild,
      ...snapshotInterval,
    }),
  );
  syncScheduler.register(
    createGithubActionsSyncable({
      ensureGithubMcpRunning: syncNeedsNoChild,
    }),
  );
  syncScheduler.register(
    createGitlabSyncable({
      ensureGitlabMcpRunning: syncNeedsNoChild,
      ...snapshotInterval,
    }),
  );
  syncScheduler.register(
    createBitbucketSyncable({
      ensureBitbucketMcpRunning: syncNeedsNoChild,
      ...snapshotInterval,
    }),
  );
  syncScheduler.register(
    createSlackSyncable({
      ensureSlackMcpRunning: syncNeedsNoChild,
    }),
  );
  syncScheduler.register(
    createTeamsSyncable({
      ensureMicrosoftMcpRunning: syncNeedsNoChild,
    }),
  );
  syncScheduler.register(
    createLinearSyncable({
      ensureLinearMcpRunning: syncNeedsNoChild,
      ...snapshotInterval,
    }),
  );
  syncScheduler.register(
    createMondaySyncable({
      ensureMondayMcpRunning: syncNeedsNoChild,
      ...(options.mondayConfig === undefined ? {} : { config: options.mondayConfig }),
    }),
  );
  syncScheduler.register(createAzureDevopsSyncable({ config: options.azureDevopsConfig }));
  syncScheduler.register(
    createJiraSyncable({
      ensureJiraMcpRunning: syncNeedsNoChild,
      ...snapshotInterval,
    }),
  );
  syncScheduler.register(
    createNotionSyncable({
      ensureNotionMcpRunning: syncNeedsNoChild,
    }),
  );
  syncScheduler.register(
    createMendeleySyncable({
      ensureMendeleyMcpRunning: syncNeedsNoChild,
    }),
  );
  syncScheduler.register(
    createWorkdaySyncable({
      ensureWorkdayMcpRunning: syncNeedsNoChild,
      loadWorkdayConfig: () => options.workdayConfig,
    }),
  );
  syncScheduler.register(
    createConfluenceSyncable({
      ensureConfluenceMcpRunning: syncNeedsNoChild,
    }),
  );
  syncScheduler.register(
    createDiscordSyncable({
      ensureDiscordMcpRunning: syncNeedsNoChild,
      historyDays: options.discordHistoryDays,
    }),
  );
  syncScheduler.register(
    createJenkinsSyncable({
      ensureJenkinsMcpRunning: syncNeedsNoChild,
    }),
  );
  syncScheduler.register(
    createCircleciSyncable({
      ensureCircleciMcpRunning: syncNeedsNoChild,
    }),
  );
  syncScheduler.register(
    createPagerdutySyncable({
      ensurePagerdutyMcpRunning: syncNeedsNoChild,
      maxPagesPerSync: options.pagerdutyMaxPagesPerSync,
    }),
  );
  syncScheduler.register(
    createKubernetesSyncable({
      ensureKubernetesMcpRunning: syncNeedsNoChild,
    }),
  );
  syncScheduler.register(
    createAwsSyncable({
      ensureAwsMcpRunning: syncNeedsNoChild,
    }),
  );
  syncScheduler.register(
    createAzureSyncable({
      ensureAzureMcpRunning: syncNeedsNoChild,
    }),
  );
  syncScheduler.register(
    createGcpSyncable({
      ensureGcpMcpRunning: syncNeedsNoChild,
    }),
  );
  syncScheduler.register(
    createBigquerySyncable({
      ensureBigqueryMcpRunning: syncNeedsNoChild,
    }),
  );
  syncScheduler.register(
    createAthenaSyncable({
      ensureAthenaMcpRunning: syncNeedsNoChild,
    }),
  );
  syncScheduler.register(
    createCloudwatchSyncable({
      ensureCloudwatchMcpRunning: syncNeedsNoChild,
    }),
  );
  syncScheduler.register(
    createSagemakerSyncable({
      ensureSagemakerMcpRunning: syncNeedsNoChild,
    }),
  );
  syncScheduler.register(
    createCloudLoggingSyncable({
      ensureCloudLoggingMcpRunning: syncNeedsNoChild,
    }),
  );
  syncScheduler.register(
    createVertexAiSyncable({
      ensureVertexAiMcpRunning: syncNeedsNoChild,
    }),
  );
  syncScheduler.register(
    createIacSyncable({
      ensureIacMcpRunning: syncNeedsNoChild,
    }),
  );
  syncScheduler.register(
    createGrafanaSyncable({
      ensureGrafanaMcpRunning: syncNeedsNoChild,
    }),
  );
  syncScheduler.register(
    createSentrySyncable({
      ensureSentryMcpRunning: syncNeedsNoChild,
    }),
  );
  syncScheduler.register(
    createNewrelicSyncable({
      ensureNewrelicMcpRunning: syncNeedsNoChild,
    }),
  );
  syncScheduler.register(
    createDatadogSyncable({
      ensureDatadogMcpRunning: syncNeedsNoChild,
    }),
  );
  syncScheduler.register(
    createSnykSyncable({
      ensureSnykMcpRunning: syncNeedsNoChild,
    }),
  );
  syncScheduler.register(
    createBitriseSyncable({
      ensureBitriseMcpRunning: syncNeedsNoChild,
    }),
  );
  syncScheduler.register(
    createCodemagicSyncable({
      ensureCodemagicMcpRunning: syncNeedsNoChild,
    }),
  );
  syncScheduler.register(
    createTestflightSyncable({
      ensureTestflightMcpRunning: syncNeedsNoChild,
    }),
  );
  syncScheduler.register(
    createFirebaseSyncable({
      ensureFirebaseMcpRunning: syncNeedsNoChild,
    }),
  );
  syncScheduler.register(
    createSonarqubeSyncable({
      ensureSonarqubeMcpRunning: syncNeedsNoChild,
    }),
  );
  registerSecuritySyncables(syncScheduler, options.db);
  registerFlagSyncables(syncScheduler, options.flagBindings);
  syncScheduler.register(
    createArgocdSyncable({
      ensureArgocdMcpRunning: syncNeedsNoChild,
    }),
  );
  syncScheduler.register(
    createFluxSyncable({
      ensureFluxMcpRunning: syncNeedsNoChild,
    }),
  );
  registerDataPlatformSyncables(syncScheduler);
  syncScheduler.register(
    createVercelSyncable({
      ensureVercelMcpRunning: syncNeedsNoChild,
    }),
  );
  syncScheduler.register(
    createNetlifySyncable({
      ensureNetlifyMcpRunning: syncNeedsNoChild,
    }),
  );
  syncScheduler.register(
    createStripeSyncable({
      ensureStripeMcpRunning: syncNeedsNoChild,
    }),
  );
  syncScheduler.register(
    createMercurySyncable({
      ensureMercuryMcpRunning: syncNeedsNoChild,
    }),
  );
  syncScheduler.register(
    createRaindropSyncable({
      ensureRaindropMcpRunning: syncNeedsNoChild,
    }),
  );
  syncScheduler.register(
    createIntercomSyncable({
      ensureIntercomMcpRunning: syncNeedsNoChild,
    }),
  );
  syncScheduler.register(
    createZendeskSyncable({
      ensureZendeskMcpRunning: syncNeedsNoChild,
    }),
  );
  syncScheduler.register(
    createLeverSyncable({
      ensureLeverMcpRunning: syncNeedsNoChild,
    }),
  );
  syncScheduler.register(
    createGreenhouseSyncable({
      ensureGreenhouseMcpRunning: syncNeedsNoChild,
    }),
  );
  syncScheduler.register(
    createPipedriveSyncable({
      ensurePipedriveMcpRunning: syncNeedsNoChild,
    }),
  );
  syncScheduler.register(
    createStackOverflowSyncable({
      ensureStackOverflowMcpRunning: syncNeedsNoChild,
    }),
  );
  syncScheduler.register(
    createZoomSyncable({
      ensureZoomMcpRunning: syncNeedsNoChild,
    }),
  );
  syncScheduler.register(
    createHubspotSyncable({
      ensureHubspotMcpRunning: syncNeedsNoChild,
    }),
  );
  syncScheduler.register(
    createMiroSyncable({
      ensureMiroMcpRunning: syncNeedsNoChild,
    }),
  );
  syncScheduler.register(
    createCanvaSyncable({
      ensureCanvaMcpRunning: syncNeedsNoChild,
    }),
  );
  syncScheduler.register(
    createFigmaSyncable({
      ensureFigmaMcpRunning: syncNeedsNoChild,
    }),
  );
  syncScheduler.register(
    createSalesforceSyncable({
      ensureSalesforceMcpRunning: syncNeedsNoChild,
    }),
  );
  syncScheduler.register(
    createZoteroSyncable({
      ensureZoteroMcpRunning: syncNeedsNoChild,
    }),
  );
  syncScheduler.register(
    createDependencytrackSyncable({
      ensureDependencytrackMcpRunning: syncNeedsNoChild,
    }),
  );
  syncScheduler.register(
    createElasticsearchSyncable({
      ensureElasticsearchMcpRunning: syncNeedsNoChild,
    }),
  );
  syncScheduler.register(
    createAirflowSyncable({
      ensureAirflowMcpRunning: syncNeedsNoChild,
    }),
  );
  syncScheduler.register(
    createPrefectSyncable({
      ensurePrefectMcpRunning: syncNeedsNoChild,
    }),
  );
  syncScheduler.register(
    createDagsterSyncable({
      ensureDagsterMcpRunning: syncNeedsNoChild,
    }),
  );
  syncScheduler.register(
    createRampSyncable({
      ensureRampMcpRunning: syncNeedsNoChild,
    }),
  );
  registerMailSyncables(syncScheduler);
  registerLocalDataSyncables(syncScheduler);
  registerCatalogAndQualitySyncables(syncScheduler);
  registerFinopsSyncables(syncScheduler, options.finops);
}
