// One finding of Amazon GuardDuty as an index item. Every value is built from a named field and nothing is spread, so a
// field AWS adds later stays out of the index by itself. The names in a finding come from whoever caused it: each text
// is made one line, and an access key id in it is cut to its last four. Pure.

import { isIP } from "node:net";

import { isAwsRegion } from "../../config/aws-security-toml.ts";
import { classifyAddress } from "../../util/ip-address.ts";
import { parseJsonObject } from "../../util/json-object.ts";
import { positiveIntegerOrNull } from "../../util/json-values.ts";
import { oneLine } from "../../util/one-line.ts";
import { parseIsoMs } from "../_lib/field-helpers.ts";
import type { SyncUpsertRow } from "../_lib/paginated-sync.ts";
import { serviceTagOf } from "../_lib/service-tag.ts";
import { asRecord } from "../unknown-record.ts";

export const GUARDDUTY_SERVICE_ID = "guardduty";
export const THREAT_TYPE = "threat";

/** `gone`: GuardDuty has deleted it. `not_watched`: its Region or detector is no longer read. */
export type ThreatState = "open" | "archived" | "gone" | "not_watched";
export type ThreatSeverity = "critical" | "high" | "medium" | "low";

export type MappedThreat = {
  readonly id: string;
  readonly updatedMs: number | null;
  readonly lastSeenMs: number | null;
  readonly state: "open" | "archived";
  readonly row: SyncUpsertRow;
};

type Rec = Record<string, unknown>;

const MAX_TITLE = 300;
const MAX_TEXT = 256;
const MAX_ADDRESSES = 20;

const ID = /^[A-Za-z0-9]{1,300}$/;
const ARN =
  /^arn:(aws[a-z-]{0,20}):guardduty:([a-z0-9-]{1,40}):\d{12}:detector\/[A-Za-z0-9]{1,300}\/finding\/([A-Za-z0-9]{1,300})$/;
const KEY_ID = /(?:AKIA|ASIA)[A-Z0-9]{16}/g;
const ONE_KEY_ID = /^(?:AKIA|ASIA)[A-Z0-9]{16}$/;

/** An id of a finding or a detector. It becomes an argument of the `aws` program, so nothing else may pass. */
export function isGuarddutyId(v: unknown): v is string {
  return typeof v === "string" && ID.test(v);
}

export function severityWord(score: number): ThreatSeverity {
  if (score >= 9) return "critical";
  if (score >= 7) return "high";
  return score >= 4 ? "medium" : "low";
}

const recordOf = (v: unknown): Rec => asRecord(v) ?? {};
const listOf = (v: unknown): readonly unknown[] => (Array.isArray(v) ? v : []);

/** Invisible characters go first, for they could stand inside a key; the cut comes last, for it could halve one. */
function text(v: unknown, max: number = MAX_TEXT): string | null {
  if (typeof v !== "string") return null;
  const masked = oneLine(v, Number.POSITIVE_INFINITY).replace(
    KEY_ID,
    (key) => `****${key.slice(-4)}`,
  );
  return masked === "" ? null : oneLine(masked, max);
}

type FindingArn = { readonly partition: string; readonly region: string };

function arnOf(arn: unknown, id: string): FindingArn | null {
  const [, partition, region, named] = typeof arn === "string" ? (ARN.exec(arn) ?? []) : [];
  if (partition === undefined || region === undefined || named !== id) return null;
  return isAwsRegion(region) ? { partition, region } : null;
}

function isSample(service: Rec): boolean {
  const value = recordOf(service["AdditionalInfo"])["Value"];
  return typeof value === "string" && parseJsonObject(value)?.["sample"] === true;
}

/** The resource a finding is about, the closest to a service first: a cluster before the instance it runs on. */
const RESOURCES: readonly (readonly [details: string, name: string])[] = [
  ["EksClusterDetails", "Name"],
  ["EcsClusterDetails", "Name"],
  ["LambdaDetails", "FunctionName"],
  ["RdsDbInstanceDetails", "DbInstanceIdentifier"],
  ["RdsLimitlessDbDetails", "DbShardGroupIdentifier"],
  ["S3BucketDetails", "Name"],
  ["InstanceDetails", "InstanceId"],
  ["AccessKeyDetails", "UserName"],
];

type Named = { readonly name: string | null; readonly service: string | null };

function named(resource: Rec, nameKey: string): Named {
  const tags = listOf(resource["Tags"]).flatMap((t) => {
    const { Key: key, Value: value } = recordOf(t);
    // Without its keys before it is cut, for the cut could halve one.
    return typeof key === "string" ? [[key, text(value, Number.POSITIVE_INFINITY)] as const] : [];
  });
  return { name: text(resource[nameKey]), service: text(serviceTagOf(tags)) };
}

function resourceOf(resource: Rec, sequence: Rec): Named {
  const [first] = listOf(sequence["Resources"]);
  if (first !== undefined) return named(recordOf(first), "Name");
  for (const [details, nameKey] of RESOURCES) {
    const [one] = [resource[details]].flat();
    const found = named(recordOf(one), nameKey);
    if (found.name !== null) return found;
  }
  return { name: null, service: null };
}

/** The part of an assumed role's principal after the colon. The role alone says nothing about a person. */
function sessionOf(principal: unknown): string | null {
  if (typeof principal !== "string") return null;
  const colon = principal.indexOf(":");
  return colon === -1 ? null : text(principal.slice(colon + 1));
}

function userOf(resource: Rec, sequence: Rec): Rec {
  const key = recordOf(resource["AccessKeyDetails"]);
  const actor = recordOf(recordOf(listOf(sequence["Actors"])[0])["User"]);
  const keyId = key["AccessKeyId"] ?? actor["CredentialUid"];
  return {
    user_name: text(key["UserName"]) ?? text(actor["Name"]),
    user_session: sessionOf(key["PrincipalId"] ?? actor["Uid"]),
    access_key_last4: typeof keyId === "string" && ONE_KEY_ID.test(keyId) ? keyId.slice(-4) : null,
  };
}

const REMOTE_ACTIONS = [
  "AwsApiCallAction",
  "NetworkConnectionAction",
  "KubernetesApiCallAction",
  "RdsLoginAttemptAction",
];

/** An address inside somebody's own network names nobody out there. */
const isPublic = (ip: string): boolean => isIP(ip) !== 0 && classifyAddress(ip) === "public";

function addressesOf(action: Rec, sequence: Rec): readonly string[] {
  const sides = [
    ...REMOTE_ACTIONS.map((key) => action[key]),
    ...listOf(recordOf(action["PortProbeAction"])["PortProbeDetails"]),
  ].map((side) => recordOf(recordOf(side)["RemoteIpDetails"]));
  const all = [
    ...sides.flatMap((ip) => [ip["IpAddressV4"], ip["IpAddressV6"]]),
    ...listOf(sequence["Endpoints"]).map((e) => recordOf(e)["Ip"]),
  ];
  const valid = all.filter((ip): ip is string => typeof ip === "string" && isPublic(ip));
  return [...new Set(valid)].slice(0, MAX_ADDRESSES);
}

function consoleUrl({ partition, region }: FindingArn, id: string): string | null {
  if (partition !== "aws") return null;
  return `https://console.aws.amazon.com/guardduty/home?region=${region}#/findings?search=id%3D${id}`;
}

function sequenceArn(v: unknown): string | null {
  return typeof v === "string" && ARN.test(v) ? v : null;
}

/** Null when it is no finding that can be read; `sample` for one GuardDuty made up on request. */
export function mapThreat(
  raw: unknown,
  ctx: {
    readonly detectorId: string;
    readonly nowMs: number;
  },
): MappedThreat | "sample" | null {
  const f = recordOf(raw);
  const { Id: id, Severity: score } = f;
  const findingType = text(f["Type"]);
  if (!isGuarddutyId(id) || findingType === null) return null;
  if (typeof score !== "number" || !Number.isFinite(score)) return null;
  const arn = arnOf(f["Arn"], id);
  if (arn === null) return null;
  const service = recordOf(f["Service"]);
  if (isSample(service)) return "sample";

  const resource = recordOf(f["Resource"]);
  const sequence = recordOf(recordOf(service["Detection"])["Sequence"]);
  const about = resourceOf(resource, sequence);
  const state = service["Archived"] === true ? "archived" : "open";
  const updatedMs = parseIsoMs(f["UpdatedAt"]);
  const lastSeenMs = parseIsoMs(service["EventLastSeen"]);
  const accountId = f["AccountId"];
  const title = text(f["Title"], MAX_TITLE) ?? findingType;
  const url = consoleUrl(arn, id);
  return {
    id,
    updatedMs,
    lastSeenMs,
    state,
    row: {
      service: GUARDDUTY_SERVICE_ID,
      type: THREAT_TYPE,
      externalId: id,
      title,
      bodyPreview: title,
      url,
      canonicalUrl: url,
      modifiedAt: lastSeenMs ?? updatedMs ?? ctx.nowMs,
      syncedAt: ctx.nowMs,
      metadata: {
        arn: f["Arn"],
        detector_id: ctx.detectorId,
        finding_type: findingType,
        severity: severityWord(score),
        severity_score: score,
        state,
        account_id: typeof accountId === "string" && /^\d{12}$/.test(accountId) ? accountId : null,
        region: arn.region,
        resource_type: text(resource["ResourceType"]),
        resource_name: about.name,
        resource_service: about.service,
        first_seen_ms: parseIsoMs(service["EventFirstSeen"]),
        last_seen_ms: lastSeenMs,
        closed_at_ms: state === "open" ? null : ctx.nowMs,
        // Whether it was old at the first look: `read-region.ts` knows, and lays its answer over this one.
        baseline: false,
        count: positiveIntegerOrNull(service["Count"]),
        sequence_arn: sequenceArn(f["AssociatedAttackSequenceArn"]),
        remote_ips: addressesOf(recordOf(service["Action"]), sequence),
        ...userOf(resource, sequence),
      },
    },
  };
}
