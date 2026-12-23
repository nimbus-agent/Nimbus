// packages/gateway/src/connectors/lazy-mesh/iac-runner/iac-jit-aws.ts
// The AWS credential of an iac child (Phase 12 Wave 5, invariant I68; static D54): the stored one, or, when the owner
// set `[iac] aws_role_arn`, a temporary one the gateway asks AWS STS for, one per child. With a role set the stored
// credential is given to the `aws sts assume-role` command alone and never to an iac child, and every failure refuses
// the call: nothing here falls back from the role to the stored key.
import type { Database } from "bun:sqlite";
import { randomBytes } from "node:crypto";
import type { IacAwsRole } from "../../../config/iac-aws-role.ts";
import { appendAuditEntry } from "../../../db/audit-chain.ts";
import { recordCredentialEgress } from "../../../egress/credential-egress.ts";
import { extensionProcessEnv } from "../../../extensions/spawn-env.ts";
import { spawnCapture } from "../../../platform/spawn-capture.ts";
import type { NimbusVault } from "../../../vault/nimbus-vault.ts";
import type { IacGrants } from "../../connector-writes/iac-grants.ts";
import { IAC_EXIT_WAIT_MS, iacEscalationGraceMs } from "../../connector-writes/iac-limits.ts";
import { asRecord } from "../../unknown-record.ts";
import { loadAwsCreds } from "../phase3-shared.ts";
import { CFN_READ_TOOLS } from "./iac-cfn.ts";
import { IAC_RUNNER_REFUSALS } from "./iac-refusals.ts";

/** What the boot gives the runner: the owner's setting, frozen for the process, and the database of the two records. */
export interface IacAwsJit {
  readonly role: IacAwsRole;
  readonly db: Database;
  /** Test seam; production: `spawnCapture`. */
  readonly run?: typeof spawnCapture;
  readonly now?: () => number;
}

export interface AwsRunContext {
  readonly vault: NimbusVault;
  readonly platform: NodeJS.Platform;
  /** Absent: no role can be set (a mesh built without the boot's options). */
  readonly jit?: IacAwsJit | undefined;
  readonly resolveAws: () => string | undefined;
  readonly isStopping: () => boolean;
}

/** STS's own minimum, and the most a session made from another role's session can last. */
const MIN_SESSION_S = 900;
const MAX_SESSION_S = 3600;
const SESSION_SLACK_MS = 120_000;
const STS_TIMEOUT_MS = 30_000;

/** A CloudFormation read's session may only read, whatever the role allows. */
const CFN_READ_POLICY = JSON.stringify({
  Version: "2012-10-17",
  Statement: [
    {
      Effect: "Allow",
      Action: ["cloudformation:Describe*", "cloudformation:Get*", "cloudformation:List*"],
      Resource: "*",
    },
  ],
});

/** Long enough for the tool's budget, its forced stop and its exit, so a run never outlives its credential. */
export function sessionSecondsFor(toolId: string, budgetMs: number): number {
  const ms = budgetMs + iacEscalationGraceMs(toolId) + IAC_EXIT_WAIT_MS + SESSION_SLACK_MS;
  return Math.max(MIN_SESSION_S, Math.ceil(ms / 1000));
}

function partitionOf(region: string): string {
  if (region.startsWith("cn-")) return "aws-cn";
  return region.startsWith("us-gov-") ? "aws-us-gov" : "aws";
}

/** The regional STS host for the role's partition; `undefined` when the region is not one of that partition. */
export function stsHostFor(arn: string, region: string): string | undefined {
  if (!/^[a-z]{2}(?:-[a-z]+)+-\d{1,2}$/.test(region)) return undefined;
  const regionPartition = partitionOf(region);
  if (arn.split(":")[1] !== regionPartition) return undefined;
  return `sts.${region}.amazonaws.com${regionPartition === "aws-cn" ? ".cn" : ""}`;
}

/** Whether a usable AWS credential is stored, and its region: never the credential itself. */
export async function awsCredentialFacts(
  vault: NimbusVault,
): Promise<{ readonly ok: boolean; readonly region: string }> {
  const { ok, region } = await loadAwsCreds(vault);
  return { ok, region };
}

/**
 * Why a run that needs an AWS credential cannot get one, for the preflight (so the owner is never asked to approve a
 * run that must fail); `undefined` when it can. Asks AWS nothing.
 */
export async function awsJitRefusal(
  ctx: AwsRunContext,
  grants: Pick<IacGrants, "clouds">,
  region?: string,
): Promise<string | undefined> {
  const role = ctx.jit?.role ?? { kind: "off" };
  if (role.kind === "off" || !grants.clouds.includes("aws")) return undefined;
  if (ctx.isStopping()) return IAC_RUNNER_REFUSALS.stopping;
  if (role.kind === "invalid") return IAC_RUNNER_REFUSALS.jitInvalidRole;
  const stored = await awsCredentialFacts(ctx.vault);
  if (!stored.ok) return IAC_RUNNER_REFUSALS.noCredential;
  if (stsHostFor(role.arn, region ?? stored.region) === undefined) {
    return IAC_RUNNER_REFUSALS.jitNoRegion;
  }
  return ctx.resolveAws() === undefined ? IAC_RUNNER_REFUSALS.jitNoCli : undefined;
}

/**
 * The AWS variables of one child. `undefined`: no role is set and no usable credential is stored. With a role set it
 * is a fresh session or a throw with a fixed text.
 */
export async function awsEnvForRun(
  ctx: AwsRunContext,
  call: { readonly toolId: string; readonly budgetMs: number; readonly region?: string },
): Promise<Record<string, string> | undefined> {
  const { jit } = ctx;
  if (jit === undefined || jit.role.kind === "off") {
    const stored = await loadAwsCreds(ctx.vault);
    if (!stored.ok) return undefined;
    return stored.env;
  }
  if (jit.role.kind !== "role") throw new Error(IAC_RUNNER_REFUSALS.jitInvalidRole);
  return mintAwsSession(ctx, jit, jit.role.arn, call);
}

async function mintAwsSession(
  ctx: AwsRunContext,
  jit: IacAwsJit,
  arn: string,
  call: { readonly toolId: string; readonly budgetMs: number; readonly region?: string },
): Promise<Record<string, string>> {
  const now = jit.now ?? Date.now;
  const stored = await loadAwsCreds(ctx.vault);
  const region = call.region ?? stored.region;
  const host = stsHostFor(arn, region);
  const aws = ctx.resolveAws();
  const seconds = sessionSecondsFor(call.toolId, call.budgetMs);
  if (!stored.ok) throw new Error(IAC_RUNNER_REFUSALS.noCredential);
  if (host === undefined) throw new Error(IAC_RUNNER_REFUSALS.jitNoRegion);
  if (aws === undefined) throw new Error(IAC_RUNNER_REFUSALS.jitNoCli);
  if (seconds > MAX_SESSION_S) throw new Error(IAC_RUNNER_REFUSALS.jitTooLong);

  const sessionName = `nimbus-${randomBytes(4).toString("hex")}`;
  const audit = (outcome: string, expiresAt?: number): void => {
    appendAuditEntry(jit.db, {
      actionType: "credential.jit.mint",
      hitlStatus: "not_required",
      actionJson: JSON.stringify({
        outcome,
        toolId: call.toolId,
        role: arn,
        sessionName,
        expiresAt,
      }),
      timestamp: now(),
    });
  };
  // I29: the row before the request; a failed append throws and nothing is asked.
  recordCredentialEgress(jit.db, { sessionName, host, now: now() });
  // The endpoint is named outright, so a configured `endpoint_url` cannot send the request to a host the row does not name.
  const args = [
    "sts",
    "assume-role",
    "--role-arn",
    arn,
    "--role-session-name",
    sessionName,
    "--duration-seconds",
    String(seconds),
    "--region",
    region,
    "--endpoint-url",
    `https://${host}`,
    "--output",
    "json",
  ];
  if (CFN_READ_TOOLS.has(call.toolId)) args.push("--policy", CFN_READ_POLICY);
  const reply = await (jit.run ?? spawnCapture)([aws, ...args], {
    env: extensionProcessEnv(stored.env),
    timeoutMs: STS_TIMEOUT_MS,
  });
  // The CLI's own words are never shown or logged: they can name accounts and users.
  if (!reply.ok) {
    audit("failed");
    throw new Error(
      reply.code === null ? IAC_RUNNER_REFUSALS.jitNoAnswer : IAC_RUNNER_REFUSALS.jitRefused,
    );
  }
  const session = parseSession(reply.stdout);
  if (session === undefined || session.expiresAt <= now() + call.budgetMs) {
    audit("unusable");
    throw new Error(IAC_RUNNER_REFUSALS.jitUnusable);
  }
  audit("minted", session.expiresAt);
  // The gateway began to stop while AWS answered: no child may start.
  if (ctx.isStopping()) throw new Error(IAC_RUNNER_REFUSALS.stopping);
  const nowhere = ctx.platform === "win32" ? "NUL" : "/dev/null";
  return {
    AWS_ACCESS_KEY_ID: session.id,
    AWS_SECRET_ACCESS_KEY: session.secret,
    AWS_SESSION_TOKEN: session.token,
    AWS_REGION: region,
    AWS_DEFAULT_REGION: region,
    // An SDK in the child does not go looking for another credential.
    AWS_CONFIG_FILE: nowhere,
    AWS_SHARED_CREDENTIALS_FILE: nowhere,
    AWS_EC2_METADATA_DISABLED: "true",
  };
}

interface Session {
  readonly id: string;
  readonly secret: string;
  readonly token: string;
  readonly expiresAt: number;
}

const ISO_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/;
const isVisible = (v: unknown): v is string => typeof v === "string" && /^[\x21-\x7e]+$/.test(v);

function parseSession(stdout: string): Session | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(stdout);
  } catch {
    return undefined;
  }
  const c = asRecord(asRecord(parsed)?.["Credentials"]);
  const id = c?.["AccessKeyId"];
  const secret = c?.["SecretAccessKey"];
  const token = c?.["SessionToken"];
  const expiration = c?.["Expiration"];
  if (!isVisible(id) || !isVisible(secret) || !isVisible(token)) return undefined;
  if (typeof expiration !== "string" || !ISO_TIME.test(expiration)) return undefined;
  const expiresAt = Date.parse(expiration);
  return Number.isFinite(expiresAt) ? { id, secret, token, expiresAt } : undefined;
}

/**
 * What an approval says about the credential of the run it approves; `undefined` when it carries no temporary one.
 * `gotAws` is what the prepared child was given, not what the grants say now: the owner can change those meanwhile.
 */
export function awsCredentialNote(jit: IacAwsJit | undefined, gotAws: boolean): string | undefined {
  if (jit?.role.kind !== "role" || !gotAws) return undefined;
  return `temporary, from role ${jit.role.arn}`;
}
