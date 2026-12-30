// The first-party connector spawners, one per mesh slot, grouped by service family under
// `connector-spawns/`. Everything outside this folder imports them from here.
export type { AccessTokenGetter } from "./connector-spawns/access-token-types.ts";
export {
  AWS_COST_HOSTS,
  buildAwsServers,
  ensureAwsMcp,
  shouldWarnOfAwsRefusal,
} from "./connector-spawns/aws.ts";
export { ensureAzureDevopsMcp } from "./connector-spawns/azure-devops.ts";
export {
  ensureCircleciMcp,
  ensureJenkinsMcp,
  ensureKubernetesMcp,
  ensurePagerdutyMcp,
  pagerdutyEnvExtras,
} from "./connector-spawns/build-and-operations.ts";
export {
  ensureBitbucketMcp,
  ensureGithubMcp,
  ensureGitlabMcp,
} from "./connector-spawns/code-hosting.ts";
export { ensureDiscordMcp, ensureSlackMcp } from "./connector-spawns/messaging.ts";
export {
  ensureCanvaMcp,
  ensureFigmaMcp,
  ensureHubspotMcp,
  ensureMendeleyMcp,
  ensureMiroMcp,
  ensureNotionMcp,
  ensureZoomMcp,
} from "./connector-spawns/oauth-connectors.ts";
export { ensureObsidianMcp, obsidianSpawnManifest } from "./connector-spawns/obsidian.ts";
export { ensurePhase3BundleMcp } from "./connector-spawns/phase3-bundle.ts";
export {
  ensureAppleMcp,
  ensureSalesforceMcp,
  ensureWorkdayMcp,
} from "./connector-spawns/spawn-time-hosts.ts";
export {
  ensureGoogleDriveMcp,
  ensureMicrosoftBundleMcp,
  type GoogleTokenDeps,
} from "./connector-spawns/suite-bundles.ts";
export {
  ensureConfluenceMcp,
  ensureJiraMcp,
  ensureLinearMcp,
  ensureMondayMcp,
  jiraCloudIdEnv,
} from "./connector-spawns/work-tracking.ts";
