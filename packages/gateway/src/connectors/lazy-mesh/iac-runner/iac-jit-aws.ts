// packages/gateway/src/connectors/lazy-mesh/iac-runner/iac-jit-aws.ts
// The stored AWS credential and the AWS STS sessions made from it (Phase 12 Wave 5, invariant I68; static D54). With
// `[iac] aws_role_arn` set the stored credential is given to the `aws sts assume-role` command alone and never to an iac
// child, and every failure refuses the call: nothing here falls back from the role to the stored key.
import type { Database } from "bun:sqlite";
import { randomBytes } from "node:crypto";
import { appendAuditEntry } from "../../../db/audit-chain.ts";
import { recordCredentialEgress } from "../../../egress/credential-egress.ts";
import { extensionProcessEnv } from "../../../extensions/spawn-env.ts";
import { spawnCapture } from "../../../platform/spawn-capture.ts";
import type { NimbusVault } from "../../../vault/nimbus-vault.ts";
import { asRecord } from "../../unknown-record.ts";
import { loadAwsCreds } from "../phase3-shared.ts";
import { CFN_READ_TOOLS } from "./iac-cfn.ts";
import {
  childAwsEnv,
  type IacAwsCall,
  isVisible,
  MAX_SESSION_S,
  sessionSecondsFor,
} from "./iac-jit-session.ts";
import { IAC_RUNNER_REFUSALS } from "./iac-refusals.ts";

export interface StsDeps {
  readonly db: Database;
  readonly vault: NimbusVault;
  readonly platform: NodeJS.Platform;
  readonly resolveAws: () => string | undefined;
  readonly isStopping: () => boolean;
  readonly run?: typeof spawnCapture;
  readonly now?: () => number;
}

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

function partitionOf(region: string): string {
  if (region.startsWith("cn-")) return "aws-cn";
  return region.startsWith("us-gov-") ? "aws-us-gov" : "aws";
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

/** The stored credential's variables, for a run with no source set; `undefined` when none is usable. */
export async function storedAwsEnv(
  vault: NimbusVault,
): Promise<Record<string, string> | undefined> {
  const stored = await loadAwsCreds(vault);
  if (!stored.ok) return undefined;
  return stored.env;
}

/** Why AWS STS cannot be asked for a session, seen without asking; `undefined` when it can. */
export async function stsRefusal(
  vault: NimbusVault,
  arn: string,
  resolveAws: () => string | undefined,
  region?: string,
): Promise<string | undefined> {
  const stored = await awsCredentialFacts(vault);
  if (!stored.ok) return IAC_RUNNER_REFUSALS.noCredential;
  if (stsHostFor(arn, region ?? stored.region) === undefined)
    return IAC_RUNNER_REFUSALS.jitNoRegion;
  return resolveAws() === undefined ? IAC_RUNNER_REFUSALS.jitNoCli : undefined;
}

export async function mintAwsSession(
  jit: StsDeps,
  arn: string,
  call: IacAwsCall,
): Promise<Record<string, string>> {
  const now = jit.now ?? Date.now;
  const stored = await loadAwsCreds(jit.vault);
  const region = call.region ?? stored.region;
  const host = stsHostFor(arn, region);
  const aws = jit.resolveAws();
  const seconds = sessionSecondsFor(call);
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
        source: "sts",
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
  recordCredentialEgress(jit.db, {
    method: "sts.assume_role",
    sourceId: sessionName,
    host,
    now: now(),
  });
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
  if (jit.isStopping()) throw new Error(IAC_RUNNER_REFUSALS.stopping);
  return childAwsEnv(jit.platform, region, session);
}

interface Session {
  readonly id: string;
  readonly secret: string;
  readonly token: string;
  readonly expiresAt: number;
}

const ISO_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/;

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
