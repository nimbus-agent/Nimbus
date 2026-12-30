// The AWS connectors (aws, athena, cloudwatch, sagemaker): one credential, one slot. Apart from the phase 3 bundle, because
// a profile's credential expires and renewing it restarts the slot.
import { extensionProcessEnv } from "../../../extensions/spawn-env.ts";
import {
  AwsProfileRefusedError,
  type AwsToolCredential,
  resolveAwsToolCredential,
} from "../aws-tool-credential.ts";
import { manifestWithExtraNetworkHosts } from "../first-party-manifests.ts";
import { connectorSpawn, LAZY_MESH } from "../keys.ts";
import { awsRegionalHosts } from "../phase3-shared.ts";
import type { AwsSlotState, MeshSpawnContext, ServerSpec } from "../slot.ts";
import { wrapServerSpec } from "../wrap-server-spec.ts";
import { claimSlot, occupySlot, type SlotClaim } from "./slot-occupy.ts";

const SLOT = LAZY_MESH.aws;
const RENEW_MARGIN_MS = 5 * 60_000;
const RENEW_AT_LEAST_MS = 60_000;
const REFUSAL_KEPT_MS = 5 * 60_000;

/** The fixed hosts of the aws cost tools, whatever the region. */
export const AWS_COST_HOSTS: readonly string[] = Object.freeze([
  "ce.us-east-1.amazonaws.com",
  "cost-optimization-hub.us-east-1.amazonaws.com",
  "budgets.amazonaws.com",
]);

/**
 * Each server and the services it calls at the region's endpoint. The aws tools call ECS, Lambda and EC2 through the CLI,
 * always there; the cost tools (connectors 0.28.0) call Cost Explorer and Cost Optimization Hub, which have one endpoint
 * each, in us-east-1, and Budgets, which is global. The validator rejects a wildcard such as `athena.*.amazonaws.com`, so
 * the region's own host is added.
 */
const AWS_SERVERS = [
  { id: "aws", regional: ["ecs", "lambda", "ec2"], fixed: AWS_COST_HOSTS },
  { id: "athena", regional: ["athena"], fixed: [] },
  { id: "cloudwatch", regional: ["logs"], fixed: [] },
  { id: "sagemaker", regional: ["api.sagemaker"], fixed: [] },
] as const;

type ReadyCredential = Extract<AwsToolCredential, { kind: "ready" }>;

export function buildAwsServers(
  { variables, region }: Pick<ReadyCredential, "variables" | "region">,
  sandboxCwd: string,
): Record<string, ServerSpec> {
  const servers: Record<string, ServerSpec> = {};
  for (const { id, regional, fixed } of AWS_SERVERS) {
    const manifest = manifestWithExtraNetworkHosts(
      id,
      [...awsRegionalHosts(region, regional), ...fixed],
      { ownerConfigured: [] }, // a region template; the host name is built in code
    );
    servers[id] = wrapServerSpec(
      { ...connectorSpawn(id), env: extensionProcessEnv(variables) },
      manifest,
      sandboxCwd,
    );
  }
  return servers;
}

/** `stale`: the slot moved while the credential was read (a sign-in), and nothing was installed. */
type FlightEnd = "installed" | "none" | "stale";

/** What was remembered counts for the slot's current generation only: a sign-in, a stop and a renewal each move it. */
function forCurrentGeneration(state: AwsSlotState, generation: number | undefined): AwsSlotState {
  if (state.generation !== generation) {
    state.generation = generation;
    state.inFlight = undefined;
    state.renewAt = undefined;
    state.refused = undefined;
  }
  return state;
}

async function fly(
  ctx: MeshSpawnContext,
  state: AwsSlotState,
  claim: SlotClaim,
  now: () => number,
): Promise<FlightEnd> {
  const moved = (): boolean => ctx.slotGeneration?.(SLOT) !== claim.generation;
  try {
    const credential = await resolveAwsToolCredential({
      vault: ctx.vault,
      auditDb: ctx.aws?.auditDb,
      platform: ctx.aws?.platform ?? process.platform,
      ...ctx.aws?.seams,
    });
    if (credential.kind === "none") return moved() ? "stale" : "none";
    if (!occupySlot(ctx, claim, "aws", buildAwsServers(credential, ctx.sandboxCwd))) return "stale";
    const { expiresAt } = credential;
    if (expiresAt !== undefined) {
      forCurrentGeneration(state, ctx.slotGeneration?.(SLOT)).renewAt = Math.max(
        expiresAt - RENEW_MARGIN_MS,
        now() + RENEW_AT_LEAST_MS,
      );
    }
    return "installed";
  } catch (error) {
    if (!(error instanceof AwsProfileRefusedError)) throw error;
    if (moved()) return "stale";
    state.refused = { error, until: now() + REFUSAL_KEPT_MS, warned: false };
    throw error;
  }
}

/** Everything up to the flight runs without a wait, so of two callers one retires the client and one starts the flight. */
async function ensureOnce(ctx: MeshSpawnContext, state: AwsSlotState): Promise<FlightEnd> {
  const now = ctx.aws?.seams?.now ?? Date.now;
  const generation = (): number | undefined => ctx.slotGeneration?.(SLOT);
  const { renewAt } = forCurrentGeneration(state, generation());
  if (renewAt !== undefined && now() >= renewAt) ctx.aws?.retire();
  const claim = claimSlot(ctx, SLOT);
  if (claim === undefined) return "installed";
  forCurrentGeneration(state, claim.generation);
  if (state.refused !== undefined && now() < state.refused.until) throw state.refused.error;
  if (state.inFlight === undefined) {
    const flight = fly(ctx, state, claim, now).finally(() => {
      if (state.inFlight === flight) state.inFlight = undefined;
    });
    state.inFlight = flight;
  }
  return state.inFlight as Promise<FlightEnd>;
}

/**
 * Starts the AWS slot, or renews it when its credential is about to expire.
 * @throws AwsProfileRefusedError when the stored profile cannot be used; repeated for five minutes without asking again.
 */
export async function ensureAwsMcp(ctx: MeshSpawnContext): Promise<void> {
  const state = ctx.aws?.state ?? {};
  if ((await ensureOnce(ctx, state)) === "stale") await ensureOnce(ctx, state);
}

/** True once for each remembered refusal, whoever met it first. */
export function shouldWarnOfAwsRefusal(ctx: MeshSpawnContext): boolean {
  const refused = ctx.aws?.state.refused;
  if (refused === undefined) return true;
  const first = !refused.warned;
  refused.warned = true;
  return first;
}
