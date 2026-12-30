import { anyGoogleOAuthVaultPresent } from "../../auth/google-access-token.ts";
import type { ConnectorServiceId } from "../connector-catalog.ts";
import { type ConnectorSecretKeyOf, readConnectorSecret } from "../connector-vault.ts";
import { isMicrosoftSignedIn } from "../oauth-service-sign-in.ts";
import { AwsProfileRefusedError } from "./aws-tool-credential.ts";
import * as defaultSpawners from "./connector-spawns.ts";
import type { LAZY_MESH } from "./keys.ts";
import { isServiceCredentialConfigured } from "./service-credential.ts";
import type { MeshSpawnContext } from "./slot.ts";

type Spawners = typeof defaultSpawners;

/** The spawner of each slot, by its name in `connector-spawns.ts`. What one resolves to is not used here. */
export type CredentialSpawners = {
  readonly [K in keyof Spawners as K extends `ensure${string}Mcp` ? K : never]: (
    ctx: MeshSpawnContext,
  ) => Promise<unknown>;
};

/** Starts one slot, or nothing when the credential it needs is not stored. */
type SlotStart = (ctx: MeshSpawnContext, spawners: CredentialSpawners) => Promise<void>;

/**
 * When `service`'s own credential is stored: the same no-network predicate the connector-write
 * listing asks before it ensures a slot ({@link isServiceCredentialConfigured}).
 */
function ifConfigured(service: ConnectorServiceId, spawner: keyof CredentialSpawners): SlotStart {
  return async (ctx, spawners) => {
    if (await isServiceCredentialConfigured(ctx.vault, service, ctx)) {
      await spawners[spawner](ctx);
    }
  };
}

/** When this one secret of `service` is stored. The spawner checks the rest. */
function ifSecretSet<S extends ConnectorServiceId>(
  service: S,
  key: ConnectorSecretKeyOf<S>,
  spawner: keyof CredentialSpawners,
): SlotStart {
  return async (ctx, spawners) => {
    const value = await readConnectorSecret(ctx.vault, service, key);
    if (value !== null && value !== "") {
      await spawners[spawner](ctx);
    }
  };
}

const startMicrosoftBundle: SlotStart = async (ctx, spawners) => {
  const ids = ["onedrive", "outlook", "teams"] as const;
  const signedIn = await Promise.all(ids.map((id) => isMicrosoftSignedIn(ctx.vault, id)));
  if (signedIn.includes(true)) {
    await spawners.ensureMicrosoftBundleMcp(ctx);
  }
};

const startGoogleBundle: SlotStart = async (ctx, spawners) => {
  if (await anyGoogleOAuthVaultPresent(ctx.vault)) {
    await spawners.ensureGoogleDriveMcp(ctx);
  }
};

/** The token alone: a sync needs no `from_email`, which `isServiceCredentialConfigured` asks for. */
const startPagerduty: SlotStart = async (ctx, spawners) => {
  const token = await readConnectorSecret(ctx.vault, "pagerduty", "api_token");
  if (token !== null && token.trim() !== "") {
    await spawners.ensurePagerdutyMcp(ctx);
  }
};

/** Figma needs both the OAuth token and the team id, which is not secret. */
const startFigma: SlotStart = async (ctx, spawners) => {
  const oauth = await readConnectorSecret(ctx.vault, "figma", "oauth");
  const teamId = await readConnectorSecret(ctx.vault, "figma", "team_id");
  if (oauth !== null && oauth !== "" && teamId !== null && teamId.trim() !== "") {
    await spawners.ensureFigmaMcp(ctx);
  }
};

/** A profile that cannot be used costs the AWS tools and nothing else: the reason is logged once, the other slots start. */
const startAws: SlotStart = async (ctx, spawners) => {
  try {
    await ifConfigured("aws", "ensureAwsMcp")(ctx, spawners);
  } catch (err) {
    if (!(err instanceof AwsProfileRefusedError)) throw err;
    if (defaultSpawners.shouldWarnOfAwsRefusal(ctx)) {
      ctx.logger?.warn({ serviceId: "aws" }, err.message);
    }
  }
};

/**
 * How each slot is started, in the order they are started. The type asks for a row for every slot of
 * {@link LAZY_MESH}.
 */
const SLOT_STARTS = {
  googleBundle: startGoogleBundle,
  microsoftBundle: startMicrosoftBundle,
  github: ifConfigured("github", "ensureGithubMcp"),
  gitlab: ifConfigured("gitlab", "ensureGitlabMcp"),
  bitbucket: ifConfigured("bitbucket", "ensureBitbucketMcp"),
  slack: ifConfigured("slack", "ensureSlackMcp"),
  linear: ifConfigured("linear", "ensureLinearMcp"),
  jira: ifConfigured("jira", "ensureJiraMcp"),
  monday: ifConfigured("monday", "ensureMondayMcp"),
  azureDevops: ifConfigured("azure_devops", "ensureAzureDevopsMcp"),
  notion: ifConfigured("notion", "ensureNotionMcp"),
  mendeley: ifSecretSet("mendeley", "oauth", "ensureMendeleyMcp"),
  workday: ifSecretSet("workday", "oauth", "ensureWorkdayMcp"),
  apple: ifSecretSet("apple", "icloud_app_password", "ensureAppleMcp"),
  zoom: ifSecretSet("zoom", "oauth", "ensureZoomMcp"),
  hubspot: ifSecretSet("hubspot", "oauth", "ensureHubspotMcp"),
  miro: ifSecretSet("miro", "oauth", "ensureMiroMcp"),
  canva: ifSecretSet("canva", "oauth", "ensureCanvaMcp"),
  figma: startFigma,
  salesforce: ifSecretSet("salesforce", "oauth", "ensureSalesforceMcp"),
  confluence: ifConfigured("confluence", "ensureConfluenceMcp"),
  discord: ifConfigured("discord", "ensureDiscordMcp"),
  jenkins: ifConfigured("jenkins", "ensureJenkinsMcp"),
  circleci: ifConfigured("circleci", "ensureCircleciMcp"),
  pagerduty: startPagerduty,
  kubernetes: ifConfigured("kubernetes", "ensureKubernetesMcp"),
  aws: startAws,
  // These two check for themselves: the vault folders, and the secrets of each service in the bundle.
  obsidian: async (ctx, spawners) => {
    await spawners.ensureObsidianMcp(ctx);
  },
  phase3Bundle: async (ctx, spawners) => {
    await spawners.ensurePhase3BundleMcp(ctx);
  },
} satisfies Readonly<Record<keyof typeof LAZY_MESH, SlotStart>>;

export async function ensureCredentialConnectorsRunning(
  ctx: MeshSpawnContext,
  spawners: CredentialSpawners = defaultSpawners,
): Promise<void> {
  for (const start of Object.values(SLOT_STARTS)) {
    await start(ctx, spawners);
  }
}
