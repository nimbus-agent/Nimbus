// One finding of AWS Security Hub as an index item. Every value is built from a named field and nothing is spread, so a
// field AWS adds later stays out of the index by itself. Every text in a finding can be somebody else's, the ids and
// tags too: AWS even names an access key by the key's own id. So each goes through `awsText`. Pure.

import { createHash } from "node:crypto";

import { isAwsRegion } from "../../config/aws-security-toml.ts";
import { asRecord } from "../../util/json-object.ts";
import { awsAccountId, awsText } from "../_lib/aws-text.ts";
import { parseIsoMs } from "../_lib/field-helpers.ts";
import type { SyncUpsertRow } from "../_lib/paginated-sync.ts";
import { serviceTagOf } from "../_lib/service-tag.ts";
import { VULNERABILITIES } from "./hub-client.ts";
import { HUB_SEVERITIES } from "./hub-region-state.ts";

export const SECURITY_HUB_SERVICE_ID = "securityhub";
export const HUB_FINDING_TYPE = "finding";

type Rec = Record<string, unknown>;

export type HubRow = SyncUpsertRow & { readonly metadata: Rec };

export type MappedHubFinding =
  | { readonly kind: "finding"; readonly id: string; readonly row: HubRow }
  /** One that AWS made up on request. */
  | { readonly kind: "sample" }
  /** `id` when it is at least known which one it is. */
  | { readonly kind: "unreadable"; readonly id: string | null };

const MAX_TITLE = 300;
const MAX_TEXT = 256;
const MAX_ID = 600;
const MAX_ADVISORIES = 20;
const PRINTABLE = /^[\x21-\x7e]{1,600}$/;

const recordOf = (v: unknown): Rec => asRecord(v) ?? {};
const listOf = (v: unknown): readonly unknown[] => (Array.isArray(v) ? v : []);
const text = (v: unknown, max: number = MAX_TEXT): string | null => awsText(v, max);
const uncut = (v: unknown): string | null => awsText(v, Number.POSITIVE_INFINITY);

const isPrintable = (v: unknown): v is string => typeof v === "string" && PRINTABLE.test(v);

/** Another vendor's id is unique only within its product. */
function idOf({ Id: id, ProductArn: product }: Rec): string | null {
  if (!isPrintable(id)) return null;
  if (id.startsWith("arn:")) return uncut(id);
  return isPrintable(product) ? uncut(`${product}/${id}`) : null;
}

function resourceOf(f: Rec): Rec {
  const resource = recordOf(listOf(f["Resources"])[0]);
  const id = text(resource["Id"], MAX_ID);
  const tags = Object.entries(recordOf(resource["Tags"]));
  const nameTag = tags.find(([key]) => key === "Name")?.[1];
  const region = [resource["Region"], f["Region"]].find(
    (r) => typeof r === "string" && isAwsRegion(r),
  );
  return {
    region: region ?? null,
    resource_id: id,
    resource_type: text(resource["Type"]),
    resource_name:
      text(nameTag) ?? text(resource["ApplicationName"]) ?? id?.split(/[/:]/).at(-1) ?? null,
    // Without its keys before it is cut, for the cut could halve one.
    resource_service: serviceTagOf(tags.map(([key, value]) => [key, uncut(value)] as const)),
  };
}

/** A version holds a digit. A word such as "NotAvailable" in its place is no fix. */
function fixOf(pkg: Rec): string | null {
  const version = text(pkg["FixedInVersion"]);
  return version !== null && /\d/.test(version) ? version : null;
}

function vulnerabilityOf(f: Rec): Rec {
  const all = listOf(f["Vulnerabilities"]).map(recordOf);
  const ids = all.flatMap((v) => [v["Id"], ...listOf(v["RelatedVulnerabilities"])]);
  const packages = all.flatMap((v) => listOf(v["VulnerablePackages"])).map(recordOf);
  const affected = packages.find((p) => fixOf(p) !== null) ?? packages[0] ?? {};
  return {
    advisory_ids: [...new Set(ids.flatMap((id) => text(id) ?? []))].slice(0, MAX_ADVISORIES),
    pkg_name: text(affected["Name"]),
    installed_version: text(affected["Version"]),
    fixed_version: fixOf(affected),
    package_manager: text(affected["PackageManager"]),
    exploit_available: all.some((v) => v["ExploitAvailable"] === "YES"),
  };
}

const isVulnerability = (f: Rec): boolean =>
  listOf(f["Types"]).some((t) => typeof t === "string" && t.startsWith(VULNERABILITIES));

export function mapHubFinding(
  raw: unknown,
  ctx: {
    readonly nowMs: number;
    /** The Region in the settings it was read from. */
    readonly readRegion: string;
  },
): MappedHubFinding {
  const f = recordOf(raw);
  if (f["Sample"] === true) return { kind: "sample" };
  const id = idOf(f);
  const label = recordOf(f["Severity"])["Label"];
  const severity = HUB_SEVERITIES.find((s) => s.toUpperCase() === label);
  const title = text(f["Title"], MAX_TITLE);
  if (id === null || severity === undefined || title === null) return { kind: "unreadable", id };
  const description = text(f["Description"], MAX_TITLE) ?? title;
  const updatedMs = parseIsoMs(f["UpdatedAt"]);
  return {
    kind: "finding",
    id,
    row: {
      service: SECURITY_HUB_SERVICE_ID,
      type: HUB_FINDING_TYPE,
      externalId: id,
      title,
      bodyPreview: description,
      url: null,
      canonicalUrl: null,
      modifiedAt: updatedMs ?? ctx.nowMs,
      syncedAt: ctx.nowMs,
      metadata: {
        kind: isVulnerability(f) ? "vuln" : "misconfig",
        severity,
        account_id: awsAccountId(f["AwsAccountId"]),
        account_name: text(f["AwsAccountName"]),
        read_region: ctx.readRegion,
        ...resourceOf(f),
        control_id: text(recordOf(f["Compliance"])["SecurityControlId"]) ?? text(f["GeneratorId"]),
        product_name: text(f["ProductName"]),
        first_seen_ms: parseIsoMs(f["FirstObservedAt"]) ?? parseIsoMs(f["CreatedAt"]),
        updated_ms: updatedMs,
        ...vulnerabilityOf(f),
        // Tells a changed text from one that was only checked again.
        text_hash: createHash("sha256")
          .update(JSON.stringify([title, description]))
          .digest("hex")
          .slice(0, 16),
      },
    },
  };
}
