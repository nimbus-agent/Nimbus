// One alert of GitHub's (Dependabot, code scanning, leaked secret) as an index item. Every value is built from a named
// field and nothing is spread, so a field GitHub adds later stays out of the index by itself. The leaked secret and every
// free-text comment, in which people paste secrets, are never read (invariant I74, static rule D60). Pure.

import { parseIsoMs, pickEnum } from "../_lib/field-helpers.ts";
import type { MappedRow } from "../mapped-row.ts";
import { asRecord } from "../unknown-record.ts";

export const GITHUB_SECURITY_SERVICE_ID = "github_security";

export type AlertList = "dependabot" | "code" | "secret";
export const ALERT_LISTS: readonly AlertList[] = ["dependabot", "code", "secret"];

export type AlertContext = {
  /** `owner/repo` as the watched list spells it. */
  readonly repo: string;
  readonly webOrigin: string;
  readonly syncedAt: number;
};

export type AlertRow = MappedRow<
  typeof GITHUB_SECURITY_SERVICE_ID,
  "vulnerability" | "finding" | "secret_incident"
>;

export type MappedAlert = {
  readonly number: number;
  readonly open: boolean;
  /** When GitHub last changed it, else when it made it. */
  readonly changedMs: number | null;
  /** Null for an alert that can be read but is not a security finding. */
  readonly row: AlertRow | null;
};

type Rec = Record<string, unknown>;
type Fields = {
  readonly type: AlertRow["type"];
  readonly title: string;
  readonly metadata: Rec;
};

const MAX_TITLE = 300;
const MAX_TEXT = 256;
const MAX_LONG = 1024;

const STATES: Readonly<Record<AlertList, ReadonlySet<string>>> = {
  dependabot: new Set(["open", "fixed", "dismissed", "auto_dismissed"]),
  code: new Set(["open", "fixed", "dismissed"]),
  secret: new Set(["open", "resolved"]),
};
/** GitHub's own words. A reason that is none of them is not copied. */
const REASONS: Readonly<Record<AlertList, ReadonlySet<string>>> = {
  dependabot: new Set(["fix_started", "inaccurate", "no_bandwidth", "not_used", "tolerable_risk"]),
  code: new Set(["false positive", "won't fix", "used in tests", "mitigated"]),
  secret: new Set([
    "false_positive",
    "wont_fix",
    "revoked",
    "used_in_tests",
    "pattern_edited",
    "pattern_deleted",
    "hidden_by_config",
  ]),
};
const SEVERITIES: ReadonlySet<string> = new Set(["low", "medium", "high", "critical"]);
const SCOPES: ReadonlySet<string> = new Set(["development", "runtime"]);
const RELATIONSHIPS: ReadonlySet<string> = new Set([
  "unknown",
  "direct",
  "transitive",
  "inconclusive",
]);
const CLASSIFICATIONS: ReadonlySet<string> = new Set(["general", "malware"]);
const VALIDITIES: ReadonlySet<string> = new Set(["active", "inactive", "unknown"]);

const CVE = /^CVE-\d{4}-\d{4,}$/i;
const GHSA = /^GHSA(?:-[a-z0-9]{4}){3}$/i;

const recordOf = (v: unknown): Rec => asRecord(v) ?? {};

function text(v: unknown, max: number = MAX_TEXT): string | null {
  return typeof v === "string" && v.trim() !== "" ? v.trim().slice(0, max) : null;
}

function advisoryId(v: unknown): string | null {
  return typeof v === "string" && (CVE.test(v) || GHSA.test(v)) ? v : null;
}

/** GitHub's own time, or null: a text that is no time is not copied. */
function time(v: unknown): string | null {
  return parseIsoMs(v) === null ? null : text(v, 40);
}

function lineOf(v: unknown): number | null {
  return typeof v === "number" && Number.isSafeInteger(v) && v > 0 ? v : null;
}

/** `v` when it is an https address on the instance itself, without user info. */
function pageUrl(v: unknown, webOrigin: string): string | null {
  if (typeof v !== "string" || v.length > MAX_LONG) return null;
  try {
    const url = new URL(v);
    const own = url.protocol === "https:" && url.origin === webOrigin;
    return own && url.username === "" && url.password === "" ? v : null;
  } catch {
    return null;
  }
}

function dependabotFields(alert: Rec): Fields {
  const dependency = recordOf(alert["dependency"]);
  const advisory = recordOf(alert["security_advisory"]);
  const vulnerability = recordOf(alert["security_vulnerability"]);
  const pkg = recordOf(vulnerability["package"]);
  const classification = pickEnum(advisory["classification"], CLASSIFICATIONS);
  const rated =
    pickEnum(vulnerability["severity"], SEVERITIES) ?? pickEnum(advisory["severity"], SEVERITIES);
  const name = text(pkg["name"]);
  const identifiers = Array.isArray(advisory["identifiers"]) ? advisory["identifiers"] : [];
  const ghsa = advisoryId(advisory["ghsa_id"]);
  return {
    type: "vulnerability",
    title:
      text(advisory["summary"], MAX_TITLE) ?? ghsa ?? `Vulnerability in ${name ?? "a package"}`,
    metadata: {
      severity: classification === "malware" ? "critical" : rated,
      ecosystem: text(pkg["ecosystem"]),
      package: name,
      manifest_path: text(dependency["manifest_path"], MAX_LONG),
      scope: pickEnum(dependency["scope"], SCOPES),
      relationship: pickEnum(dependency["relationship"], RELATIONSHIPS),
      classification,
      ghsa_id: ghsa,
      cve_id: advisoryId(advisory["cve_id"]),
      advisory_ids: identifiers.flatMap((i) => advisoryId(recordOf(i)["value"]) ?? []),
      vulnerable_range: text(vulnerability["vulnerable_version_range"]),
      fix_version: text(recordOf(vulnerability["first_patched_version"])["identifier"]),
    },
  };
}

/** Null for a rule without a security rating: it is about quality. */
function codeFields(alert: Rec): Fields | null {
  const rule = recordOf(alert["rule"]);
  const severity = pickEnum(rule["security_severity_level"], SEVERITIES);
  if (severity === null) return null;
  // The instance's message is not copied: a scanner may quote the code in it.
  const location = recordOf(recordOf(alert["most_recent_instance"])["location"]);
  const id = text(rule["id"]);
  return {
    type: "finding",
    title: text(rule["description"], MAX_TITLE) ?? id ?? "Code scanning alert",
    metadata: {
      severity,
      tool: text(recordOf(alert["tool"])["name"]),
      rule: id,
      file_path: text(location["path"], MAX_LONG),
      line: lineOf(location["start_line"]),
      cve_id: id !== null && CVE.test(id) ? id : null,
    },
  };
}

function secretFields(alert: Rec): Fields {
  const validity = pickEnum(alert["validity"], VALIDITIES);
  const leaked = alert["publicly_leaked"];
  const type = text(alert["secret_type"]);
  const typeName = text(alert["secret_type_display_name"]);
  const location = recordOf(alert["first_location_detected"]);
  return {
    type: "secret_incident",
    title: typeName ?? type ?? "Leaked secret",
    metadata: {
      // GitHub gives a leaked secret no rating; this one is Nimbus's own.
      severity: validity === "active" || leaked === true ? "critical" : "high",
      secret_type: type,
      secret_type_name: typeName,
      validity,
      publicly_leaked: typeof leaked === "boolean" ? leaked : null,
      file_path: text(location["path"], MAX_LONG),
      line: lineOf(location["start_line"]),
    },
  };
}

const FIELDS: Readonly<Record<AlertList, (alert: Rec) => Fields | null>> = {
  dependabot: dependabotFields,
  code: codeFields,
  secret: secretFields,
};

export function alertExternalId(repo: string, list: AlertList, number: number): string {
  return `${repo.toLowerCase()}#${list}-${String(number)}`;
}

function closing(list: AlertList, alert: Rec, open: boolean): Rec {
  if (open) return { closed_at: null, closed_reason: null };
  const at =
    time(alert["fixed_at"]) ??
    time(alert["dismissed_at"]) ??
    time(alert["auto_dismissed_at"]) ??
    time(alert["resolved_at"]);
  const reason = list === "secret" ? alert["resolution"] : alert["dismissed_reason"];
  return { closed_at: at, closed_reason: pickEnum(reason, REASONS[list]) };
}

/** Null when it is not one of GitHub's alerts: no number, or a state GitHub does not have. */
export function mapAlert(list: AlertList, raw: unknown, ctx: AlertContext): MappedAlert | null {
  const alert = asRecord(raw);
  if (alert === undefined) return null;
  const number = lineOf(alert["number"]);
  const state = pickEnum(alert["state"], STATES[list]);
  if (number === null || state === null) return null;
  const open = state === "open";
  const changedMs = parseIsoMs(alert["updated_at"]) ?? parseIsoMs(alert["created_at"]);
  const known = { number, open, changedMs };
  const fields = FIELDS[list](alert);
  if (fields === null) return { ...known, row: null };
  const url = pageUrl(alert["html_url"], ctx.webOrigin);
  return {
    ...known,
    row: {
      service: GITHUB_SECURITY_SERVICE_ID,
      type: fields.type,
      externalId: alertExternalId(ctx.repo, list, number),
      title: fields.title,
      bodyPreview: fields.title,
      url,
      canonicalUrl: url,
      modifiedAt: changedMs ?? ctx.syncedAt,
      syncedAt: ctx.syncedAt,
      metadata: {
        repo: ctx.repo,
        repo_urn: `github:${ctx.repo.toLowerCase()}`,
        alert_number: number,
        state,
        created_at: time(alert["created_at"]),
        updated_at: time(alert["updated_at"]),
        ...closing(list, alert, open),
        ...fields.metadata,
      },
    },
  };
}
