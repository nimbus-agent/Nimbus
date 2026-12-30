// The only AWS commands of the GuardDuty connector: three reads, and one that looks into the local AWS settings.
// Nothing here changes anything in AWS. An answer that is cut, damaged or not what AWS documents is an error or says so;
// it is never a shorter answer, because what is missing from a list counts as closed.

import { isAwsRegion } from "../../config/aws-security-toml.ts";
import { awsCliFailed, unexpectedAnswer, unreadableAnswer } from "../../sync/request-failed.ts";
import type { SyncRequestFailedError } from "../../sync/types.ts";
import { asRecord } from "../../util/json-object.ts";
import { awsNextToken, parseAwsReply } from "../_lib/aws-cli.ts";
import { isGuarddutyId } from "./threat-mapping.ts";

export type FindingQuery =
  /** Every finding that is not archived, the worst first. */
  | { readonly kind: "open" }
  /** What changed at `sinceMs` or later, archived or not. */
  | { readonly kind: "changed"; readonly sinceMs: number }
  /** Which of `ids` GuardDuty still has. */
  | { readonly kind: "ids"; readonly ids: readonly string[]; readonly openOnly: boolean };

/** Why a Region gave no answer. The text the command printed is in neither message. */
export class GuarddutyError extends Error {
  constructor(
    readonly state: "not_allowed" | "failed",
    readonly error: SyncRequestFailedError,
  ) {
    super(error.message);
    this.name = "GuarddutyError";
  }
}

type RunAws = (
  args: string[],
) => Promise<{ readonly ok: boolean; readonly text: string; readonly stderr?: string }>;

/** `region` null is the Region of the stored credentials. */
export type GuarddutyClient = {
  /** The Region in the local AWS settings, or null. Asks nobody. */
  profileRegion(): Promise<string | null>;
  detector(region: string | null): Promise<string | null>;
  findingIds(
    region: string | null,
    detectorId: string,
    query: FindingQuery,
    max: number,
  ): Promise<{ readonly ids: readonly string[]; readonly cut: boolean }>;
  /** At most 50 ids. */
  findings(
    region: string | null,
    detectorId: string,
    ids: readonly string[],
  ): Promise<readonly unknown[]>;
};

/** `UnrecognizedClient…` is also what AWS answers in a Region that is not enabled for the account. */
const NOT_ALLOWED =
  /An error occurred \((?:AccessDenied\w*|UnauthorizedOperation|UnrecognizedClient\w*)\)/;

const OPEN = { "service.archived": { Equals: ["false"] } };

function requestOf(query: FindingQuery): Record<string, unknown> {
  switch (query.kind) {
    case "open":
      return {
        FindingCriteria: { Criterion: OPEN },
        SortCriteria: { AttributeName: "severity", OrderBy: "DESC" },
      };
    case "changed":
      return {
        FindingCriteria: { Criterion: { updatedAt: { GreaterThanOrEqual: query.sinceMs } } },
      };
    case "ids":
      return {
        FindingCriteria: {
          Criterion: { id: { Equals: query.ids }, ...(query.openOnly ? OPEN : {}) },
        },
      };
  }
}

type Asked = {
  readonly thing: string;
  readonly region: string | null;
  /** The ids in the command. Checked before it is started. */
  readonly ids: readonly string[];
  readonly args: string[];
  readonly listKey: string;
};

async function askList(
  run: RunAws,
  { thing, region, ids, args, listKey }: Asked,
): Promise<{ readonly list: readonly unknown[]; readonly cut: boolean }> {
  const known = region === null || isAwsRegion(region);
  const where = known ? (region ?? "the profile's own Region") : "an unknown Region";
  const what = `GuardDuty ${thing} in ${where}`;
  if (!known || !ids.every(isGuarddutyId)) {
    throw new GuarddutyError("failed", unexpectedAnswer(what));
  }
  const answer = await run([...args, ...(region === null ? [] : ["--region", region])]);
  if (!answer.ok) {
    const state = NOT_ALLOWED.test(answer.stderr ?? "") ? "not_allowed" : "failed";
    throw new GuarddutyError(state, awsCliFailed(what, answer.stderr));
  }
  const body = parseAwsReply(answer.text);
  const list = asRecord(body)?.[listKey];
  if (!Array.isArray(list)) throw new GuarddutyError("failed", unreadableAnswer(what, answer.text));
  return { list, cut: awsNextToken(body, "NextToken") !== null };
}

function idsOf(what: string, list: readonly unknown[]): readonly string[] {
  if (list.every(isGuarddutyId)) return list;
  throw new GuarddutyError("failed", unexpectedAnswer(what));
}

export function guarddutyClient(run: RunAws): GuarddutyClient {
  return {
    async profileRegion() {
      const { ok, text } = await run(["configure", "get", "region"]);
      const region = text.trim();
      return ok && isAwsRegion(region) ? region : null;
    },
    async detector(region) {
      const args = ["guardduty", "list-detectors"];
      const { list } = await askList(run, {
        thing: "detectors",
        region,
        ids: [],
        args,
        listKey: "DetectorIds",
      });
      return idsOf("GuardDuty detectors", list)[0] ?? null;
    },
    async findingIds(region, detectorId, query, max) {
      const request = JSON.stringify({ DetectorId: detectorId, ...requestOf(query) });
      const { list, cut } = await askList(run, {
        thing: "list of findings",
        region,
        ids: [detectorId, ...(query.kind === "ids" ? query.ids : [])],
        args: [
          "guardduty",
          "list-findings",
          "--cli-input-json",
          request,
          "--max-items",
          String(max),
        ],
        listKey: "FindingIds",
      });
      return { ids: idsOf("GuardDuty list of findings", list), cut };
    },
    async findings(region, detectorId, ids) {
      const request = JSON.stringify({ DetectorId: detectorId, FindingIds: ids });
      const { list } = await askList(run, {
        thing: "findings",
        region,
        ids: [detectorId, ...ids],
        args: ["guardduty", "get-findings", "--cli-input-json", request],
        listKey: "Findings",
      });
      return list;
    },
  };
}
