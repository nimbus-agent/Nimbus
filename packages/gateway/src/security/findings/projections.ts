/** Per-source projections of indexed scanner items into normalized security findings (Phase 12). */

import { codeUnitCompare } from "../../util/code-unit-compare.ts";
import {
  type FindingKind,
  type FindingSeverity,
  type FindingSource,
  type FindingStatus,
  normalizeAdvisoryId,
  normalizePackage,
  normalizeSeverity,
  normalizeStatus,
  parseForgeRepoUrn,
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
  return [...new Set(ids.map(normalizeAdvisoryId))].sort(codeUnitCompare);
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

/** Where a SonarQube row points; issues and hotspots carry the same fields. */
function sonarLocation(meta: Parameters<Projector>[0]) {
  return {
    repoUrn: repoUrnFromUrl(raw(meta, "scm_url")),
    projectRef: ref("sonarqube", str(meta, "project_key")),
    filePath: str(meta, "file_path"),
    line: intOrNull(raw(meta, "line")),
    rule: str(meta, "rule"),
  };
}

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
    ...sonarLocation(meta),
  };
  return { ...base, dedupeKey: codeDedupeKey(base) };
};

const HOTSPOT_SEVERITY: Readonly<Record<string, FindingSeverity>> = {
  high: "high",
  medium: "medium",
  low: "low",
};

/**
 * A hotspot's status: to review is open; reviewed and fixed is resolved, reviewed and safe is
 * suppressed, and reviewed and acknowledged (SonarQube's meaning: the risk is real and still needs a
 * fix) is open, as is a reviewed hotspot with no known resolution.
 */
function hotspotStatus(status: string | null, resolution: string | null): FindingStatus {
  if (status !== "REVIEWED") return "open";
  if (resolution === "FIXED") return "resolved";
  return resolution === "SAFE" ? "suppressed" : "open";
}

const projectSonarHotspot: Projector = (meta) => {
  const probability = str(meta, "vulnerability_probability");
  const key = probability?.trim().toLowerCase() ?? "";
  const base = {
    ...BASE,
    source: "sonarqube" as const,
    kind: "code" as const,
    severity: Object.hasOwn(HOTSPOT_SEVERITY, key) ? (HOTSPOT_SEVERITY[key] ?? "info") : "info",
    rawSeverity: probability,
    status: hotspotStatus(str(meta, "status"), str(meta, "resolution")),
    rawStatus: str(meta, "status"),
    ...sonarLocation(meta),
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

/**
 * Trivy's `Result.Type` for a language package, mapped to the ecosystem `normalizePackage` expects, so
 * a Trivy and a Snyk report of one package get one key. Anything else (OS packages such as `alpine` or
 * `debian`, config types) has no package ecosystem.
 */
const TRIVY_ECOSYSTEMS: Readonly<Record<string, string>> = {
  npm: "npm",
  yarn: "npm",
  pnpm: "npm",
  bun: "npm",
  pip: "pypi",
  pipenv: "pypi",
  poetry: "pypi",
  uv: "pypi",
  gomod: "go",
  gobinary: "go",
  cargo: "cargo",
  rustbinary: "cargo",
  bundler: "gem",
  gemspec: "gem",
  composer: "composer",
  jar: "maven",
  pom: "maven",
  gradle: "maven",
  sbt: "maven",
  nuget: "nuget",
  "dotnet-core": "nuget",
  conan: "conan",
  cocoapods: "cocoapods",
  swift: "swift",
  pub: "pub",
  hex: "hex",
};

function trivyEcosystem(resultType: string | null): string | null {
  return resultType !== null && Object.hasOwn(TRIVY_ECOSYSTEMS, resultType)
    ? (TRIVY_ECOSYSTEMS[resultType] ?? null)
    : null;
}

// `vulnerability_id` plus `vendor_ids` (Trivy's GHSA, DLA and the like), read here rather than through
// `advisoryIdsOf`, whose keys are Snyk's.
function trivyAdvisoryIds(meta: Meta): readonly string[] {
  const vendor = raw(meta, "vendor_ids");
  const ids = [str(meta, "vulnerability_id"), ...(Array.isArray(vendor) ? vendor : [])].filter(
    (x): x is string => typeof x === "string" && x.trim() !== "",
  );
  return [...new Set(ids.map(normalizeAdvisoryId))].sort(codeUnitCompare);
}

function trivyRepoUrn(meta: Meta): string | null {
  const urn = str(meta, "repo_urn");
  return urn === null ? null : parseForgeRepoUrn(urn);
}

/**
 * Trivy's own `status` (`fixed`, `affected`, `will_not_fix`) describes the advisory, not this finding: a
 * finding is in the index only while the last scan reported it, so it is always open, and the raw status
 * is not carried (a `fixed` there means "a fix exists", which would read as resolved).
 */
const projectTrivy: Projector = (meta) => {
  const kind = raw(meta, "kind");
  const base = {
    ...BASE,
    source: "trivy" as const,
    ...severityOf("trivy", meta),
    status: normalizeStatus("trivy", {}),
    repoUrn: trivyRepoUrn(meta),
    projectRef: ref("trivy", str(meta, "repo_path")),
  };
  if (kind === "vuln") {
    const ecosystem = trivyEcosystem(str(meta, "result_type"));
    return {
      ...base,
      kind: "vuln",
      // `normalizePackage(null, name)` answers `unknown:<name>`; no ecosystem must mean no key.
      packageKey: ecosystem === null ? null : normalizePackage(ecosystem, str(meta, "pkg_name")),
      packageVersion: str(meta, "installed_version"),
      fixedVersion: str(meta, "fixed_version"),
      advisoryIds: trivyAdvisoryIds(meta),
    };
  }
  if (kind !== "misconfig") return null;
  const code = {
    ...base,
    kind: "misconfig" as const,
    rule: str(meta, "misconfig_id"),
    filePath: str(meta, "target"),
    line: intOrNull(raw(meta, "start_line")),
  };
  return { ...code, dedupeKey: codeDedupeKey(code) };
};

function positiveInt(v: unknown): number | null {
  return typeof v === "number" && Number.isSafeInteger(v) && v > 0 ? v : null;
}

/**
 * A secret incident. GitGuardian's own validity check is the exploit signal: a secret that is still
 * valid and not revoked. Nothing is fetched for it. The key carries the incident id only, so a secret
 * never merges across sources (spec 5.1); no id means no key, never `gitguardian:null`.
 */
const projectGitguardian: Projector = (meta) => {
  const id = positiveInt(raw(meta, "incident_id"));
  return {
    ...BASE,
    source: "gitguardian",
    kind: "secret",
    ...severityOf("gitguardian", meta),
    status: normalizeStatus("gitguardian", { status: raw(meta, "status") }),
    rawStatus: str(meta, "status"),
    repoUrn: repoUrnFromUrl(raw(meta, "source_url")),
    projectRef: ref("gitguardian", str(meta, "source_full_name")),
    filePath: str(meta, "file_path"),
    rule: str(meta, "detector"),
    exploitSignal:
      raw(meta, "validity") === "valid" && raw(meta, "secret_revoked") !== true
        ? "valid secret"
        : null,
    dedupeKey: id === null ? null : `gitguardian:${id}`,
  };
};

/** What Dependabot, code scanning and secret scanning say alike. */
function githubBase(meta: Meta) {
  const urn = str(meta, "repo_urn");
  return {
    ...BASE,
    source: "github_security" as const,
    ...severityOf("github_security", meta),
    status: normalizeStatus("github_security", {
      status: raw(meta, "state"),
      resolution: raw(meta, "closed_reason"),
    }),
    rawStatus: str(meta, "state"),
    repoUrn: urn === null ? null : parseForgeRepoUrn(urn),
  };
}

const projectDependabot: Projector = (meta) => ({
  ...githubBase(meta),
  kind: "vuln",
  packageKey: normalizePackage(str(meta, "ecosystem"), str(meta, "package")),
  fixedVersion: str(meta, "fix_version"),
  filePath: str(meta, "manifest_path"),
  advisoryIds: advisoryIdsOf(meta),
});

/** A CVE that a scanner such as Trivy uploaded there is a vulnerability, whose package GitHub does not name. */
const projectCodeScanning: Projector = (meta) => {
  const base = {
    ...githubBase(meta),
    filePath: str(meta, "file_path"),
    line: intOrNull(raw(meta, "line")),
    rule: str(meta, "rule"),
  };
  if (str(meta, "cve_id") !== null)
    return { ...base, kind: "vuln", advisoryIds: advisoryIdsOf(meta) };
  return { ...base, kind: "code", dedupeKey: codeDedupeKey(base) };
};

function leakSignal(meta: Meta): string | null {
  if (raw(meta, "validity") === "active") return "valid secret";
  return raw(meta, "publicly_leaked") === true ? "publicly leaked secret" : null;
}

/** No dedupe key: a secret is always listed alone. The rating is Nimbus's own, so there is no raw one. */
const projectGithubSecret: Projector = (meta) => {
  const base = githubBase(meta);
  return {
    ...base,
    kind: "secret",
    rawSeverity: null,
    filePath: str(meta, "file_path"),
    line: intOrNull(raw(meta, "line")),
    rule: str(meta, "secret_type"),
    exploitSignal: base.status === "open" ? leakSignal(meta) : null,
  };
};

const PROJECTORS: Readonly<Record<string, Projector>> = {
  "snyk:vulnerability": projectSnyk,
  "semgrep:finding": projectSemgrep,
  "sonarqube:code_issue": projectSonar,
  "sonarqube:security_hotspot": projectSonarHotspot,
  "wiz:issue": projectWiz,
  "trivy:finding": projectTrivy,
  "gitguardian:secret_incident": projectGitguardian,
  "github_security:vulnerability": projectDependabot,
  "github_security:finding": projectCodeScanning,
  "github_security:secret_incident": projectGithubSecret,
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
