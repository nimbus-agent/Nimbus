/** Per-source projections of indexed scanner items into normalized security findings (Phase 12). */

import {
  compareCodeUnits,
  type FindingKind,
  type FindingSeverity,
  type FindingSource,
  type FindingStatus,
  normalizeAdvisoryId,
  normalizePackage,
  normalizeSeverity,
  normalizeStatus,
  repoUrnFromUrl,
} from "./normalize.ts";

export interface SecurityFindingProjection {
  readonly source: FindingSource;
  readonly kind: FindingKind;
  readonly severity: FindingSeverity;
  readonly rawSeverity: string | null;
  readonly status: FindingStatus;
  readonly rawStatus: string | null;
  readonly packageKey: string | null;
  readonly packageVersion: string | null;
  readonly fixedVersion: string | null;
  readonly repoUrn: string | null;
  readonly projectRef: string | null;
  readonly filePath: string | null;
  readonly line: number | null;
  readonly rule: string | null;
  readonly confidence: "high" | "medium" | "low" | null;
  readonly exploitSignal: string | null;
  readonly advisoryIds: readonly string[];
  readonly dedupeKey: string | null;
}

type Meta = Record<string, unknown>;
type Projector = (meta: Meta) => SecurityFindingProjection | null;

// Index access via a helper: tsc TS4111 forbids `meta.x` on an index signature while Biome useLiteralKeys forbids `meta["x"]`.
function raw(meta: Meta, key: string): unknown {
  return meta[key];
}

function str(meta: Meta, key: string): string | null {
  const v = meta[key];
  return typeof v === "string" && v.trim() !== "" ? v : null;
}

function firstString(v: unknown): string | null {
  if (!Array.isArray(v)) return null;
  const first: unknown = v[0];
  return typeof first === "string" && first.trim() !== "" ? first : null;
}

function intOrNull(v: unknown): number | null {
  return typeof v === "number" && Number.isInteger(v) ? v : null;
}

function confidenceOf(v: unknown): "high" | "medium" | "low" | null {
  const s = typeof v === "string" ? v.trim().toLowerCase() : "";
  return s === "high" || s === "medium" || s === "low" ? s : null;
}

function ref(prefix: string, id: string | null): string | null {
  return id === null ? null : `${prefix}:${id}`;
}

function advisoryIdsOf(meta: Meta): readonly string[] {
  const list = raw(meta, "advisory_ids");
  const arr = Array.isArray(list) ? list : [];
  const ids = arr.filter((x): x is string => typeof x === "string" && x.trim() !== "");
  if (ids.length === 0) {
    const cve = str(meta, "cve_id");
    if (cve !== null) ids.push(cve);
  }
  return [...new Set(ids.map(normalizeAdvisoryId))].sort(compareCodeUnits);
}

const BASE: SecurityFindingProjection = {
  source: "snyk",
  kind: "vuln",
  severity: "info",
  rawSeverity: null,
  status: "open",
  rawStatus: null,
  packageKey: null,
  packageVersion: null,
  fixedVersion: null,
  repoUrn: null,
  projectRef: null,
  filePath: null,
  line: null,
  rule: null,
  confidence: null,
  exploitSignal: null,
  advisoryIds: [],
  dedupeKey: null,
};

function codeDedupeKey(
  p: Pick<SecurityFindingProjection, "repoUrn" | "filePath" | "rule" | "line">,
) {
  if (p.repoUrn === null || p.filePath === null || p.rule === null) return null;
  return `${p.repoUrn}|${p.filePath}|${p.rule}|${p.line ?? ""}`;
}

function severityOf(source: FindingSource, meta: Meta) {
  return {
    severity: normalizeSeverity(source, raw(meta, "severity")) ?? "info",
    rawSeverity: str(meta, "severity"),
  };
}

/**
 * Snyk's legacy exploit maturity is `Mature` / `Proof of concept` / `No known exploit` / `No data` as UI
 * labels (https://docs.snyk.io/manage-issues/issue-management/view-exploits); the v1 API sends them
 * hyphenated and lower-cased (`no-known-exploit`, `no-data`), and CVSS v4 adds `Not Defined`. Only a real
 * signal survives.
 */
function exploitSignalOf(exploit: string | null): string | null {
  if (exploit === null) return null;
  const key = exploit.toLowerCase().replaceAll(/[^a-z]/g, "");
  return key === "" || key === "noknownexploit" || key === "nodata" || key === "notdefined"
    ? null
    : exploit;
}

const projectSnyk: Projector = (meta) => {
  const exploit = str(meta, "exploit_maturity");
  return {
    ...BASE,
    source: "snyk",
    kind: raw(meta, "type") === "license" ? "license" : "vuln",
    ...severityOf("snyk", meta),
    status: normalizeStatus("snyk", { ignored: raw(meta, "ignored") }),
    rawStatus: raw(meta, "ignored") === true ? "ignored" : null,
    packageKey: normalizePackage(str(meta, "ecosystem"), str(meta, "affected_package")),
    packageVersion: firstString(raw(meta, "affected_versions")),
    fixedVersion: str(meta, "fix_version"),
    repoUrn: repoUrnFromUrl(raw(meta, "remote_repo_url")),
    projectRef: ref("snyk", str(meta, "project_id")),
    exploitSignal: exploitSignalOf(exploit),
    advisoryIds: advisoryIdsOf(meta),
  };
};

const projectSemgrep: Projector = (meta) => {
  const base = {
    ...BASE,
    source: "semgrep" as const,
    kind: "code" as const,
    ...severityOf("semgrep", meta),
    status: normalizeStatus("semgrep", {
      status: raw(meta, "status"),
      triage: raw(meta, "triage_state"),
    }),
    rawStatus: str(meta, "status"),
    repoUrn: repoUrnFromUrl(raw(meta, "repository_url")),
    projectRef: ref("semgrep", str(meta, "repository")),
    filePath: str(meta, "file_path"),
    line: intOrNull(raw(meta, "line")),
    rule: str(meta, "rule_name"),
    confidence: confidenceOf(raw(meta, "confidence")),
  };
  return { ...base, dedupeKey: codeDedupeKey(base) };
};

const projectSonar: Projector = (meta) => {
  if (raw(meta, "type") !== "VULNERABILITY") return null;
  const base = {
    ...BASE,
    source: "sonarqube" as const,
    kind: "code" as const,
    ...severityOf("sonarqube", meta),
    status: normalizeStatus("sonarqube", {
      status: raw(meta, "status"),
      resolution: raw(meta, "resolution"),
    }),
    rawStatus: str(meta, "status"),
    repoUrn: repoUrnFromUrl(raw(meta, "scm_url")),
    projectRef: ref("sonarqube", str(meta, "project_key")),
    filePath: str(meta, "file_path"),
    line: intOrNull(raw(meta, "line")),
    rule: str(meta, "rule"),
  };
  return { ...base, dedupeKey: codeDedupeKey(base) };
};

const projectWiz: Projector = (meta) => {
  const rule = str(meta, "source_rule_id");
  const entity = str(meta, "entity_id");
  return {
    ...BASE,
    source: "wiz",
    kind: "misconfig",
    ...severityOf("wiz", meta),
    status: normalizeStatus("wiz", { status: raw(meta, "status") }),
    rawStatus: str(meta, "status"),
    repoUrn: repoUrnFromUrl(raw(meta, "repo_url")),
    projectRef: ref("wiz", firstString(raw(meta, "project_ids"))),
    rule,
    dedupeKey: rule !== null && entity !== null ? `wiz|${entity}|${rule}` : null,
  };
};

const PROJECTORS: Readonly<Record<string, Projector>> = {
  "snyk:vulnerability": projectSnyk,
  "semgrep:finding": projectSemgrep,
  "sonarqube:code_issue": projectSonar,
  "wiz:issue": projectWiz,
};

export const PROJECTED_ITEM_TYPES: readonly { service: string; type: string }[] = Object.keys(
  PROJECTORS,
).map((k) => {
  const [service = "", type = ""] = k.split(":");
  return { service, type };
});

export function projectSecurityFinding(item: {
  readonly service: string;
  readonly type: string;
  readonly externalId: string;
  readonly metadata: Record<string, unknown>;
}): SecurityFindingProjection | null {
  const projector = Object.hasOwn(PROJECTORS, `${item.service}:${item.type}`)
    ? PROJECTORS[`${item.service}:${item.type}`]
    : undefined;
  return projector === undefined ? null : projector(item.metadata);
}
