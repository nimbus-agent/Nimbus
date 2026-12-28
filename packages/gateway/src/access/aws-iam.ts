/**
 * The only AWS commands of the access review (I72, static D58): five reads, through the stored
 * credential. Nothing here changes anything in AWS. An answer that is cut, too large or not what
 * AWS documents is an error, never a shorter answer.
 */
import { awsCliJson, parseJson } from "../connectors/_lib/aws-cli.ts";
import { field, type Json } from "../supplychain/json-read.ts";
import type { SyncContext } from "../sync/types.ts";
import { isRecord } from "../util/json-object.ts";

const INVENTORY_TIMEOUT_MS = 120_000;
const CALL_TIMEOUT_MS = 30_000;
export const INVENTORY_MAX_BYTES = 64 * 1024 * 1024;
const REPORT_MAX_BYTES = 16 * 1024 * 1024;

/** The only ARNs that become an argument. A path with other characters is legal in AWS and is never asked about. */
const SUBJECT_ARN = /^arn:aws[a-z-]*:iam::\d{12}:(?:user|role|policy)\/[\w+=,.@/-]{1,512}$/;
const JOB_ID = /^[A-Za-z0-9-]{8,64}$/;
/** Never a form the AWS command would open as a file or an address (`file://`, `http://`). */
const MARKER = /^[\w+/=.~-]{1,4096}$/;

export const isSubjectArn = (arn: string): boolean => SUBJECT_ARN.test(arn);

export type AwsReadFailure = "denied" | "throttled" | "failed";

/** Why AWS gave no answer. `gap` is a fixed sentence: the command's own text can name accounts and people. */
export class AwsReadError extends Error {
  constructor(
    readonly kind: AwsReadFailure,
    readonly gap: string,
  ) {
    super(gap);
    this.name = "AwsReadError";
  }
}

export interface AwsAnswer {
  readonly ok: boolean;
  readonly text: string;
  readonly stderr?: string;
}

export interface AwsLimits {
  readonly timeoutMs: number;
  readonly maxStdoutBytes: number;
}

export type AwsCall = (args: string[], limits: AwsLimits) => Promise<AwsAnswer>;

/** Every command of a run uses `credentials`: one stored in mid-run could be of another account. */
export function awsCallOf(
  ctx: SyncContext,
  signal: AbortSignal,
  credentials: Readonly<Record<string, string>>,
): AwsCall {
  return (args, { timeoutMs, maxStdoutBytes }) =>
    awsCliJson(ctx, args, timeoutMs, { maxStdoutBytes, signal, credentials });
}

/**
 * The Regions IAM records use in, from the IAM guide's "last accessed information" page, read
 * 2026-12-23. All of them began in 2023 or earlier, so each covers the longest `unused_days`. A
 * Region AWS adds later is untracked until it is written here.
 */
const TRACKED_REGIONS = new Set(
  `us-east-1 us-east-2 us-west-1 us-west-2 af-south-1 ap-east-1 ap-south-1 ap-south-2
   ap-southeast-1 ap-southeast-2 ap-southeast-3 ap-southeast-4 ap-northeast-1 ap-northeast-2
   ap-northeast-3 ca-central-1 eu-central-1 eu-central-2 eu-west-1 eu-west-2 eu-west-3 eu-south-1
   eu-south-2 eu-north-1 il-central-1 me-south-1 me-central-1 sa-east-1 us-gov-east-1
   us-gov-west-1`.split(/\s+/),
);
const REGION = /^[a-z]{2}(?:-[a-z]+)+-\d{1,2}$/;

const DENIED = /\((?:AccessDenied\w*|UnauthorizedOperation)\)/;
const THROTTLED = /\((?:Throttling\w*|TooManyRequests\w*|RequestLimitExceeded|SlowDown)\)/;
const BAD_LOGIN =
  /\((?:InvalidClientTokenId|ExpiredToken\w*|SignatureDoesNotMatch|UnrecognizedClient\w*|InvalidAccessKeyId)\)|Unable to locate credentials|Token has expired|SSO session/i;

function failure(action: string, stderr: string): Error {
  if (BAD_LOGIN.test(stderr)) {
    // Not `UnauthenticatedError`: that parks a sync until its credential is verified, and storing an
    // AWS credential verifies nothing, so the sync would stay parked.
    return new Error("AWS refused the stored credential (nimbus connector auth aws)");
  }
  if (DENIED.test(stderr)) {
    return new AwsReadError("denied", `the stored AWS credential may not call ${action}`);
  }
  if (THROTTLED.test(stderr)) {
    return new AwsReadError(
      "throttled",
      `AWS is limiting calls to ${action}; it is asked again later`,
    );
  }
  return new AwsReadError(
    "failed",
    `${action} gave no usable answer: the aws command is missing or failed, or took too long or wrote too much`,
  );
}

const unreadable = (action: string): AwsReadError =>
  new AwsReadError("failed", `the answer to ${action} could not be read`);

export interface Page {
  readonly body: Json;
  readonly bytes: number;
  readonly next: string | null;
}

export interface AwsIam {
  account(): Promise<string>;
  /** The Regions the account has switched on and IAM records no use in. */
  untrackedRegions(): Promise<readonly string[]>;
  inventoryPage(marker: string | null): Promise<Page>;
  startReport(arn: string): Promise<string>;
  reportPage(jobId: string, marker: string | null): Promise<Page>;
}

function nextMarker(action: string, body: Json): string | null {
  if (body["IsTruncated"] !== true) return null;
  const marker = body["Marker"];
  if (typeof marker !== "string" || !MARKER.test(marker)) throw unreadable(action);
  return marker;
}

export function awsIam(call: AwsCall): AwsIam {
  const read = async (
    action: string,
    args: string[],
    timeoutMs: number,
    maxStdoutBytes: number,
  ): Promise<Page> => {
    const answer = await call(args, { timeoutMs, maxStdoutBytes });
    if (!answer.ok) throw failure(action, answer.stderr ?? "");
    const body = parseJson(answer.text);
    if (!isRecord(body)) throw unreadable(action);
    return { body, bytes: answer.text.length, next: nextMarker(action, body) };
  };
  const from = (marker: string | null): string[] => (marker === null ? [] : [`--marker=${marker}`]);
  return {
    async account() {
      const action = "sts:GetCallerIdentity";
      const { body } = await read(
        action,
        ["sts", "get-caller-identity"],
        CALL_TIMEOUT_MS,
        REPORT_MAX_BYTES,
      );
      const account = field(body, "Account");
      if (typeof account !== "string" || !/^\d{12}$/.test(account)) throw unreadable(action);
      return account;
    },
    async untrackedRegions() {
      const action = "account:ListRegions";
      const { body } = await read(
        action,
        ["account", "list-regions"],
        CALL_TIMEOUT_MS,
        REPORT_MAX_BYTES,
      );
      const regions = body["Regions"];
      // The command follows the pages itself, so a token here means the list was cut.
      if (
        !Array.isArray(regions) ||
        regions.length === 0 ||
        typeof body["NextToken"] === "string"
      ) {
        throw unreadable(action);
      }
      return regions.flatMap((r): string[] => {
        const name = field(r, "RegionName");
        const status = field(r, "RegionOptStatus");
        if (typeof name !== "string" || !REGION.test(name) || typeof status !== "string") {
          throw unreadable(action);
        }
        return status === "DISABLED" || TRACKED_REGIONS.has(name) ? [] : [name];
      });
    },
    inventoryPage: (marker) =>
      read(
        "iam:GetAccountAuthorizationDetails",
        [
          "iam",
          "get-account-authorization-details",
          "--no-paginate",
          "--filter",
          "User",
          "Role",
          "Group",
          "LocalManagedPolicy",
          ...from(marker),
        ],
        INVENTORY_TIMEOUT_MS,
        INVENTORY_MAX_BYTES,
      ),
    async startReport(arn) {
      const action = "iam:GenerateServiceLastAccessedDetails";
      if (!isSubjectArn(arn)) throw unreadable(action);
      const { body } = await read(
        action,
        [
          "iam",
          "generate-service-last-accessed-details",
          `--arn=${arn}`,
          "--granularity=ACTION_LEVEL",
        ],
        CALL_TIMEOUT_MS,
        REPORT_MAX_BYTES,
      );
      const id = field(body, "JobId");
      if (typeof id !== "string" || !JOB_ID.test(id)) throw unreadable(action);
      return id;
    },
    reportPage(jobId, marker) {
      return read(
        "iam:GetServiceLastAccessedDetails",
        ["iam", "get-service-last-accessed-details", `--job-id=${jobId}`, ...from(marker)],
        CALL_TIMEOUT_MS,
        REPORT_MAX_BYTES,
      );
    },
  };
}
