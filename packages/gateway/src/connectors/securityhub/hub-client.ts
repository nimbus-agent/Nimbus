// The only AWS command of the Security Hub connector, a read, and one that looks into the local AWS settings. Nothing
// here changes anything in AWS. An answer that is damaged is an error or says so, never a shorter answer: what is
// missing from a list counts as repaired.

import { isAwsRegion } from "../../config/aws-security-toml.ts";
import { awsCliFailed, unexpectedAnswer, unreadableAnswer } from "../../sync/request-failed.ts";
import type { SyncRequestFailedError } from "../../sync/types.ts";
import { asRecord } from "../../util/json-object.ts";
import { awsNextToken, parseAwsReply } from "../_lib/aws-cli.ts";
import { AWS_NOT_ALLOWED, awsProfileRegion, type RunAws } from "../_lib/aws-region-ask.ts";
import type { HubSeverity } from "./hub-region-state.ts";

/** AWS's own name for the findings that are vulnerabilities, Amazon Inspector's among them. */
export const VULNERABILITIES = "Software and Configuration Checks/Vulnerabilities";
const PAGE = "100";

export type HubQuestion = {
  readonly severity: HubSeverity;
  readonly kind: "misconfig" | "vuln";
};

/** Why a Region gave no answer. The text the command printed is in neither message. */
export class HubError extends Error {
  constructor(
    readonly state: "not_enabled" | "not_allowed" | "failed",
    readonly error: SyncRequestFailedError,
  ) {
    super(error.message);
    this.name = "HubError";
  }
}

export type HubPage = {
  readonly findings: readonly unknown[];
  /** `damaged`: there is more, and no way to ask for it. The error is for after the page was taken. */
  readonly next:
    | { readonly kind: "none" }
    | { readonly kind: "damaged"; readonly error: HubError }
    | { readonly kind: "token"; readonly token: string };
};

/** `region` null is the Region of the stored credentials. */
export type HubClient = {
  /** The Region in the local AWS settings, or null. Asks nobody. */
  profileRegion(): Promise<string | null>;
  /** At most a hundred open findings, the newest change first; `token` goes on where a page ended. */
  findings(region: string | null, question: HubQuestion, token: string | null): Promise<HubPage>;
};

/** AWS answers with this one code when Security Hub is off and when somebody may not ask. */
const NOT_ENABLED = /An error occurred \(InvalidAccessException\).*\bnot subscribed\b/;
const NOT_ALLOWED = /An error occurred \(InvalidAccessException\)/;
/** It becomes an argument of the `aws` program; Windows takes 32,767 characters for a whole command. */
const TOKEN = /^[A-Za-z0-9+/=_][A-Za-z0-9+/=_-]{0,16383}$/;

const equals = (...values: string[]) => values.map((Value) => ({ Value, Comparison: "EQUALS" }));

function requestOf({ severity, kind }: HubQuestion): Record<string, unknown> {
  const sort =
    kind === "misconfig"
      ? { ComplianceStatus: equals("FAILED") }
      : { Type: [{ Value: VULNERABILITIES, Comparison: "PREFIX" }] };
  return {
    Filters: {
      SeverityLabel: equals(severity.toUpperCase()),
      RecordState: equals("ACTIVE"),
      WorkflowStatus: equals("NEW", "NOTIFIED"),
      ...sort,
    },
    // When there are too many, the ones that changed last are kept, and every run keeps the same ones.
    SortCriteria: [{ Field: "UpdatedAt", SortOrder: "desc" }],
  };
}

function refusalOf(stderr: string): HubError["state"] {
  if (NOT_ENABLED.test(stderr)) return "not_enabled";
  return NOT_ALLOWED.test(stderr) || AWS_NOT_ALLOWED.test(stderr) ? "not_allowed" : "failed";
}

function nextOf(body: unknown, what: string): HubPage["next"] {
  const token = awsNextToken(body, "NextToken");
  if (token === null) return { kind: "none" };
  return TOKEN.test(token)
    ? { kind: "token", token }
    : { kind: "damaged", error: new HubError("failed", unexpectedAnswer(what)) };
}

export function hubClient(run: RunAws): HubClient {
  return {
    profileRegion: () => awsProfileRegion(run),
    async findings(region, question, token) {
      const known = region === null || isAwsRegion(region);
      const where = known ? (region ?? "the profile's own Region") : "an unknown Region";
      const what = `Security Hub findings in ${where}`;
      if (!known) throw new HubError("failed", unexpectedAnswer(what));
      const answer = await run([
        "securityhub",
        "get-findings",
        "--cli-input-json",
        JSON.stringify(requestOf(question)),
        "--page-size",
        PAGE,
        "--max-items",
        PAGE,
        ...(token === null ? [] : [`--starting-token=${token}`]),
        ...(region === null ? [] : ["--region", region]),
      ]);
      if (!answer.ok) {
        throw new HubError(refusalOf(answer.stderr ?? ""), awsCliFailed(what, answer.stderr));
      }
      const body = parseAwsReply(answer.text);
      const findings = asRecord(body)?.["Findings"];
      if (!Array.isArray(findings)) {
        throw new HubError("failed", unreadableAnswer(what, answer.text));
      }
      return { findings, next: nextOf(body, what) };
    },
  };
}
