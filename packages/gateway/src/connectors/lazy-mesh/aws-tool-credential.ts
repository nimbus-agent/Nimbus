// The credential of the AWS connectors' tools (aws, athena, cloudwatch, sagemaker). Their children run in the sandbox and
// cannot read the owner's `~/.aws`, so a stored profile is resolved here, by the owner's own `aws`, and a child gets the
// resulting credential and never the profile's name.
import type { Database } from "bun:sqlite";
import { randomBytes } from "node:crypto";

import { recordCredentialEgress } from "../../egress/credential-egress.ts";
import { extensionProcessEnv } from "../../extensions/spawn-env.ts";
import { spawnCapture } from "../../platform/spawn-capture.ts";
import type { NimbusVault } from "../../vault/nimbus-vault.ts";
import { AWS_OUTPUT_ENCODING } from "../_lib/aws-cli.ts";
import { cliEnvFor } from "../local-auth/local-auth-env.ts";
import { asRecord } from "../unknown-record.ts";
import { type AwsKey, childAwsEnv, isVisible, parseExpiration } from "./aws-child-env.ts";
import { isSafeRegion, loadAwsCreds } from "./phase3-shared.ts";

/** Fixed texts: none names the profile or repeats the CLI's words, which can name accounts and users. */
export const AWS_PROFILE_REFUSALS = Object.freeze({
  noCredential:
    "aws: the stored AWS profile gave no credential. Sign in to it again (`aws sso login --profile <name>` for an SSO " +
    "profile), update the AWS CLI if it does not know `aws configure export-credentials`, or store access keys instead.",
  noAnswer:
    "aws: the AWS CLI gave no answer for the stored profile within 10 seconds. A profile that asks for an MFA code cannot " +
    "be used by the tools; use one that does not, or store access keys.",
  noCli: "aws: a stored AWS profile needs the AWS CLI, version 2, on the gateway's PATH.",
  unusable:
    "aws: the AWS CLI returned a credential the gateway cannot use, or one that is about to expire.",
  badName: "aws: the stored AWS profile name is not usable; run `nimbus connector auth aws` again.",
  noLedger: "aws: the egress ledger is not available, so the AWS profile is not used.",
});

export class AwsProfileRefusedError extends Error {
  constructor(reason: keyof typeof AWS_PROFILE_REFUSALS) {
    super(AWS_PROFILE_REFUSALS[reason]);
    this.name = "AwsProfileRefusedError";
  }
}

/** Test seams. */
export interface AwsCredentialSeams {
  readonly resolveAws?: () => string | undefined;
  readonly run?: typeof spawnCapture;
  readonly now?: () => number;
}

export interface AwsToolCredentialDeps extends AwsCredentialSeams {
  readonly vault: NimbusVault;
  readonly auditDb: Database | undefined;
  readonly platform: NodeJS.Platform;
}

export type AwsToolCredential =
  | { readonly kind: "none" }
  | {
      readonly kind: "ready";
      /** The child's AWS variables; `extensionProcessEnv` adds the rest (I1). */
      readonly variables: Record<string, string>;
      /** Empty when none is known. */
      readonly region: string;
      /** Milliseconds; absent for a credential that does not expire. */
      readonly expiresAt?: number;
    };

const CLI_LIMITS = { timeoutMs: 10_000, maxStdoutBytes: 64 * 1024 } as const;
/** A credential with less than this left is refused: a child would start with a dead one. */
const MIN_LIFE_MS = 60_000;

/** A leading `-` would be read as a flag. */
function isUsableProfileName(name: string): boolean {
  // biome-ignore lint/suspicious/noControlCharactersInRegex: control characters are what is refused
  return name !== "" && !name.startsWith("-") && !/[\x00-\x1f\x7f]/.test(name);
}

/** The path of an `aws` that can be started; on Windows only an `.exe`, which version 2 is. */
function usableAws(deps: AwsToolCredentialDeps): string | undefined {
  const aws = (deps.resolveAws ?? (() => Bun.which("aws") ?? undefined))();
  if (aws === undefined) return undefined;
  return deps.platform === "win32" && !/\.exe$/i.test(aws) ? undefined : aws;
}

/** Runs the owner's `aws` outside the sandbox, with no credential in its environment. */
function runAws(
  deps: AwsToolCredentialDeps,
  aws: string,
  args: readonly string[],
): ReturnType<typeof spawnCapture> {
  return (deps.run ?? spawnCapture)([aws, ...args], {
    env: extensionProcessEnv({ ...cliEnvFor("aws", process.env), ...AWS_OUTPUT_ENCODING }),
    ...CLI_LIMITS,
  });
}

/** The profile's own region; empty for every failure. It reads files only, so it has no ledger row. */
async function profileRegion(deps: AwsToolCredentialDeps, profile: string): Promise<string> {
  const aws = usableAws(deps);
  if (aws === undefined || !isUsableProfileName(profile)) return "";
  const reply = await runAws(deps, aws, ["configure", "get", "region", "--profile", profile]);
  const region = reply.ok ? reply.stdout.trim() : "";
  return isSafeRegion(region) ? region : "";
}

function parseExport(
  stdout: string,
  now: number,
): { readonly key: AwsKey; readonly expiresAt?: number } | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(stdout);
  } catch {
    return undefined;
  }
  const c = asRecord(parsed);
  const id = c?.["AccessKeyId"];
  const secret = c?.["SecretAccessKey"];
  const token = c?.["SessionToken"];
  const expiration = c?.["Expiration"];
  if (c?.["Version"] !== 1 || !isVisible(id) || !isVisible(secret)) return undefined;
  if (token !== undefined && !isVisible(token)) return undefined;
  const key: AwsKey = { id, secret, token };
  if (expiration === undefined) return { key };
  const expiresAt = parseExpiration(expiration);
  if (expiresAt === undefined || expiresAt <= now + MIN_LIFE_MS) return undefined;
  return { key, expiresAt };
}

/** Asks the owner's `aws` for the profile's credential. Every local refusal comes before the ledger row. */
async function exportProfile(
  deps: AwsToolCredentialDeps,
  profile: string,
): Promise<{ readonly key: AwsKey; readonly expiresAt?: number }> {
  const now = deps.now ?? Date.now;
  if (!isUsableProfileName(profile)) throw new AwsProfileRefusedError("badName");
  const aws = usableAws(deps);
  if (aws === undefined) throw new AwsProfileRefusedError("noCli");
  if (deps.auditDb === undefined) throw new AwsProfileRefusedError("noLedger");
  // I29: the row before the command, which may ask AWS SSO or STS, more than once and at hosts only the profile names. A
  // failed append throws and nothing runs.
  recordCredentialEgress(deps.auditDb, {
    method: "aws.profile_export",
    sourceId: `nimbus-${randomBytes(4).toString("hex")}`,
    host: "aws",
    now: now(),
  });
  const reply = await runAws(deps, aws, [
    "configure",
    "export-credentials",
    "--profile",
    profile,
    "--format",
    "process",
  ]);
  if (reply.code === null) throw new AwsProfileRefusedError("noAnswer");
  if (!reply.ok) throw new AwsProfileRefusedError("noCredential");
  const exported = parseExport(reply.stdout, now());
  if (exported === undefined) throw new AwsProfileRefusedError("unusable");
  return exported;
}

/**
 * The variables the AWS tools' children get. Stored access keys are used as they are; a profile alone is exported.
 * @throws AwsProfileRefusedError when the stored profile cannot be used, and the ledger's own error when it cannot be written.
 */
export async function resolveAwsToolCredential(
  deps: AwsToolCredentialDeps,
): Promise<AwsToolCredential> {
  const stored = await loadAwsCreds(deps.vault);
  if (!stored.ok) return { kind: "none" };
  const id = stored.env["AWS_ACCESS_KEY_ID"];
  const secret = stored.env["AWS_SECRET_ACCESS_KEY"];
  const profile = stored.env["AWS_PROFILE"] ?? "";
  const { key, expiresAt } =
    id !== undefined && secret !== undefined
      ? { key: { id, secret }, expiresAt: undefined }
      : await exportProfile(deps, profile);
  const region =
    stored.region === "" && profile !== "" ? await profileRegion(deps, profile) : stored.region;
  return {
    kind: "ready",
    variables: { ...childAwsEnv(deps.platform, region, key), ...AWS_OUTPUT_ENCODING },
    region,
    ...(expiresAt === undefined ? {} : { expiresAt }),
  };
}
