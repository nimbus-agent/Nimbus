import type { NimbusVault } from "../../../vault/nimbus-vault.ts";
import { type ConnectorServiceId, credentialsReusedFrom } from "../../connector-catalog.ts";
import { LAZY_MESH } from "../keys.ts";
import {
  phase3AddArgocdMcp,
  phase3AddAzureMcp,
  phase3AddBigeyeMcp,
  phase3AddBitriseMcp,
  phase3AddCloudhealthMcp,
  phase3AddCloudzeroMcp,
  phase3AddCodemagicMcp,
  phase3AddDatadogMcp,
  phase3AddFirebaseMcp,
  phase3AddFirehydrantMcp,
  phase3AddFlagsmithMcp,
  phase3AddFlexeraMcp,
  phase3AddFluxMcp,
  phase3AddGcpMcp,
  phase3AddGitguardianMcp,
  phase3AddIacMcp,
  phase3AddKubecostMcp,
  phase3AddLaunchdarklyMcp,
  phase3AddLookerMcp,
  phase3AddMlflowMcp,
  phase3AddMonteCarloMcp,
  phase3AddNetlifyMcp,
  phase3AddOktaMcp,
  phase3AddOpencostMcp,
  phase3AddPowerBiMcp,
  phase3AddSemgrepMcp,
  phase3AddSnowflakeMcp,
  phase3AddSonarqubeMcp,
  phase3AddSplitMcp,
  phase3AddTableauMcp,
  phase3AddTestflightMcp,
  phase3AddUnleashMcp,
  phase3AddVantageMcp,
  phase3AddVercelMcp,
} from "../phase3-config.ts";
import { isServiceCredentialConfigured } from "../service-credential.ts";
import type { MeshSpawnContext, ServerSpec } from "../slot.ts";
import type { MeshEnsureRunners } from "./ensure-runners.ts";

type Phase3ServerAdder = (
  vault: NimbusVault,
  servers: Record<string, ServerSpec>,
  sandboxCwd: string,
) => Promise<void>;

/**
 * The phase-3 bundle services, each with the SPAWNER's own credential check: the `phase3Add*`
 * function registers the server only when the service's own vault secrets are present.
 */
const PHASE3_LISTING_ADDERS: Readonly<Record<string, Phase3ServerAdder>> = {
  snowflake: phase3AddSnowflakeMcp,
  tableau: phase3AddTableauMcp,
  looker: phase3AddLookerMcp,
  powerbi: phase3AddPowerBiMcp,
  montecarlo: phase3AddMonteCarloMcp,
  bigeye: phase3AddBigeyeMcp,
  vantage: phase3AddVantageMcp,
  opencost: phase3AddOpencostMcp,
  kubecost: phase3AddKubecostMcp,
  cloudzero: phase3AddCloudzeroMcp,
  // Connectors 0.36.0: the budget writes of all three, and the anomaly and recommendation answers.
  datadog: phase3AddDatadogMcp,
  cloudhealth: phase3AddCloudhealthMcp,
  flexera: phase3AddFlexeraMcp,
  argocd: phase3AddArgocdMcp,
  flux: phase3AddFluxMcp,
  launchdarkly: phase3AddLaunchdarklyMcp,
  flagsmith: phase3AddFlagsmithMcp,
  unleash: phase3AddUnleashMcp,
  split: phase3AddSplitMcp,
  mlflow: phase3AddMlflowMcp,
  azure: phase3AddAzureMcp,
  gcp: phase3AddGcpMcp,
  // D2: the iac server, LISTED in its no-network bundle slot so the model door can read the write
  // and prepare tools' schemas; the plan, show, apply and CloudFormation children run in their own
  // per-call profiles, never in this slot.
  iac: phase3AddIacMcp,
  // D3b: the deploy triggers and mobile release. Each adder is the SPAWNER's own credential check
  // (a token, or the TestFlight key trio, or the Firebase service account and app ids).
  vercel: phase3AddVercelMcp,
  netlify: phase3AddNetlifyMcp,
  bitrise: phase3AddBitriseMcp,
  codemagic: phase3AddCodemagicMcp,
  testflight: phase3AddTestflightMcp,
  firebase: phase3AddFirebaseMcp,
  // Connectors 0.25.0: the security triage writes (Phase 12 slice 5), each on its own credential.
  semgrep: phase3AddSemgrepMcp,
  sonarqube: phase3AddSonarqubeMcp,
  gitguardian: phase3AddGitguardianMcp,
  okta: phase3AddOktaMcp,
  firehydrant: phase3AddFirehydrantMcp,
};

/**
 * The per-service slots (the name is historical: it began as the wave-2 services; C1 added
 * `onedrive` and `pagerduty`, and D1 `bitbucket`, `jenkins`, `circleci` and `github_actions`): the slot each one's server runs in and the mesh method that ensures
 * exactly that slot, in ONE row so the two cannot drift. Their credential check is
 * {@link isServiceCredentialConfigured} (per SERVICE, never per slot: the Google and Microsoft
 * bundles host siblings).
 */
const WAVE2_LISTING: Readonly<
  Record<
    string,
    {
      readonly slot: string;
      readonly ensure: keyof MeshEnsureRunners;
      readonly recheck?: true;
    }
  >
> = {
  gmail: { slot: LAZY_MESH.googleBundle, ensure: "ensureGoogleDriveRunning" },
  google_drive: { slot: LAZY_MESH.googleBundle, ensure: "ensureGoogleDriveRunning" },
  // Connectors 0.20.0: the Google Calendar event writes, in the same bundle (own key only).
  google_calendar: { slot: LAZY_MESH.googleBundle, ensure: "ensureGoogleDriveRunning" },
  outlook: { slot: LAZY_MESH.microsoftBundle, ensure: "ensureMicrosoftBundleRunning" },
  teams: { slot: LAZY_MESH.microsoftBundle, ensure: "ensureMicrosoftBundleRunning" },
  onedrive: { slot: LAZY_MESH.microsoftBundle, ensure: "ensureMicrosoftBundleRunning" },
  pagerduty: { slot: LAZY_MESH.pagerduty, ensure: "ensurePagerdutyRunning" },
  github: { slot: LAZY_MESH.github, ensure: "ensureGithubRunning" },
  gitlab: { slot: LAZY_MESH.gitlab, ensure: "ensureGitlabRunning" },
  // GitHub Actions is a second server in the github client: the same slot, the same PAT.
  github_actions: { slot: LAZY_MESH.github, ensure: "ensureGithubRunning" },
  bitbucket: { slot: LAZY_MESH.bitbucket, ensure: "ensureBitbucketRunning" },
  jenkins: { slot: LAZY_MESH.jenkins, ensure: "ensureJenkinsRunning" },
  circleci: { slot: LAZY_MESH.circleci, ensure: "ensureCircleciRunning" },
  slack: { slot: LAZY_MESH.slack, ensure: "ensureSlackRunning" },
  linear: { slot: LAZY_MESH.linear, ensure: "ensureLinearRunning" },
  jira: { slot: LAZY_MESH.jira, ensure: "ensureJiraRunning" },
  monday: { slot: LAZY_MESH.monday, ensure: "ensureMondayRunning" },
  azure_devops: {
    slot: LAZY_MESH.azureDevops,
    ensure: "ensureAzureDevopsRunning",
    recheck: true,
  },
  notion: { slot: LAZY_MESH.notion, ensure: "ensureNotionRunning" },
  confluence: { slot: LAZY_MESH.confluence, ensure: "ensureConfluenceRunning" },
  discord: { slot: LAZY_MESH.discord, ensure: "ensureDiscordRunning" },
  apple: { slot: LAZY_MESH.apple, ensure: "ensureAppleRunning" },
  obsidian: { slot: LAZY_MESH.obsidian, ensure: "ensureObsidianRunning" },
  // One credential and one slot: an expired profile credential restarts these four and nothing else.
  aws: { slot: LAZY_MESH.aws, ensure: "ensureAwsRunning" },
  athena: { slot: LAZY_MESH.aws, ensure: "ensureAwsRunning" },
  cloudwatch: { slot: LAZY_MESH.aws, ensure: "ensureAwsRunning" },
  sagemaker: { slot: LAZY_MESH.aws, ensure: "ensureAwsRunning" },
  // D3a: the listing slot (no network) only LISTS the nine k8s tools; the runner executes them.
  kubernetes: { slot: LAZY_MESH.kubernetes, ensure: "ensureKubernetesRunning" },
};

/** One {@link LazyConnectorMesh.listFirstPartyServerTools} entry: its slot, credential and ensure. */
export interface FirstPartyListingEntry {
  readonly slot: string;
  /** The SERVICE's own credential is stored. Reads the Vault/context only: no refresh, no network. */
  configured(): Promise<boolean>;
  /** Ensures exactly {@link slot}; never another slot. */
  ensure(): Promise<void>;
  /** Ensure again once the tools are listed: the child holds a setting that may have changed meanwhile. */
  readonly recheck?: boolean;
}

/** The services outside the per-service table above whose server runs in a slot of its own or a suite's. */
const UNLISTED_SLOTS: ReadonlyMap<string, string> = new Map(
  Object.entries({
    google_meet: LAZY_MESH.googleBundle,
    google_photos: LAZY_MESH.googleBundle,
    mendeley: LAZY_MESH.mendeley,
    workday: LAZY_MESH.workday,
    zoom: LAZY_MESH.zoom,
    hubspot: LAZY_MESH.hubspot,
    miro: LAZY_MESH.miro,
    canva: LAZY_MESH.canva,
    figma: LAZY_MESH.figma,
    salesforce: LAZY_MESH.salesforce,
  }),
);

/**
 * The slot whose process reads `service`'s credential. A service that syncs with another one's
 * credential answers with that one's slot. Every service without a slot of its own runs in the
 * phase 3 bundle, which holds more services than {@link PHASE3_LISTING_ADDERS} lists; a service that
 * runs nowhere is matched to the bundle too, which only costs a needless respawn.
 */
export function meshSlotOf(service: string): string {
  const own = Object.hasOwn(WAVE2_LISTING, service)
    ? WAVE2_LISTING[service]?.slot
    : UNLISTED_SLOTS.get(service);
  if (own !== undefined) return own;
  const owner = credentialsReusedFrom(service as ConnectorServiceId);
  return owner === undefined ? LAZY_MESH.phase3Bundle : meshSlotOf(owner);
}

/**
 * The explicit listing map: the phase-3 services on the phase-3 bundle (`PHASE3_LISTING_ADDERS`) (today's spawner probe)
 * and each per-service-slot service (`WAVE2_LISTING`) on its own slot. Each `ensure` calls the mesh's own `ensure*Running`
 * method at call time (a test seam), and names exactly that service's slot.
 */
export function buildFirstPartyListing(
  vault: NimbusVault,
  spawnContext: MeshSpawnContext,
  mesh: MeshEnsureRunners,
): Readonly<Record<string, FirstPartyListingEntry>> {
  const out: Record<string, FirstPartyListingEntry> = {};
  for (const [service, adder] of Object.entries(PHASE3_LISTING_ADDERS)) {
    out[service] = {
      slot: LAZY_MESH.phase3Bundle,
      configured: async () => {
        const probe: Record<string, ServerSpec> = {};
        await adder(vault, probe, spawnContext.sandboxCwd);
        return Object.hasOwn(probe, service);
      },
      ensure: () => mesh.ensurePhase3BundleRunning(),
    };
  }
  for (const [service, row] of Object.entries(WAVE2_LISTING)) {
    out[service] = {
      slot: row.slot,
      configured: () => isServiceCredentialConfigured(vault, service, spawnContext),
      // Looked up at call time (a test seam), not captured.
      ensure: () => (mesh[row.ensure] as () => Promise<void>)(),
      recheck: row.recheck === true,
    };
  }
  return out;
}
