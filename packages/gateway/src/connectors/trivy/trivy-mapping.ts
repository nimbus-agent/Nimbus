// Phase 12 slice 3 (T7): one Trivy `fs` JSON report to `trivy:finding` items. The report is
// `unknown`: every field read is validated (strings, integers, arrays) and a malformed entry is
// skipped and counted, never thrown. Only the allow-listed fields below are ever read, so a field
// that can hold secret material (`Secrets[]` and their `Match`, `Licenses[]`, a misconfiguration's
// `Message`, `Description`, `CauseMetadata.Code`, `Traces`, `References`, or any field this file
// does not name) never reaches an item. Only `Status: "FAIL"` misconfigurations become items.
import { createHash } from "node:crypto";

export const TRIVY_ITEM_TYPE = "finding";
export const TRIVY_TITLE_MAX = 200;
export const TRIVY_VULN_TITLE_MAX = 200;
export const TRIVY_RESOLUTION_MAX = 512;
/** Every other stored string (ids, names, versions, URLs). */
const FIELD_MAX = 512;
const VENDOR_IDS_MAX = 20;
/** Bounds one repository's items, far under `REPLACE_ITEM_SET_MAX_KEEP`. */
export const TRIVY_MAX_FINDINGS_PER_REPO = 5_000;
/** The report schema this mapping was written against (Trivy 0.77). */
const SCHEMA_VERSION = 2;

/** A stored metadata value: JSON-safe primitives and string arrays only. */
export type TrivyMetadataValue = string | number | readonly string[] | null;

export interface TrivyFinding {
  readonly externalId: string;
  readonly title: string;
  readonly metadata: Readonly<Record<string, TrivyMetadataValue>>;
}

export interface TrivyRepoRef {
  readonly path: string;
  /** The checked forge URN, or null (Unattributed). */
  readonly urn: string | null;
}

export type TrivyMapResult =
  | {
      readonly ok: true;
      readonly findings: TrivyFinding[];
      readonly skipped: number;
      /** The per-repository cap cut the report short. */
      readonly capped: boolean;
    }
  | { readonly ok: false; readonly reason: string };

type Obj = Record<string, unknown>;

const isObj = (v: unknown): v is Obj => v !== null && typeof v === "object" && !Array.isArray(v);

/** An own field of `o` (never one from its prototype). */
const field = (o: Obj, key: string): unknown => (Object.hasOwn(o, key) ? o[key] : undefined);

/** A non-empty string, capped; anything else is null. */
function str(v: unknown, max = FIELD_MAX): string | null {
  if (typeof v !== "string" || v === "") return null;
  return v.length > max ? v.slice(0, max) : v;
}

/** A non-negative integer line number, or null. */
function line(v: unknown): number | null {
  return typeof v === "number" && Number.isSafeInteger(v) && v >= 0 ? v : null;
}

function strings(v: unknown): string[] {
  if (!Array.isArray(v)) return [];
  const out: string[] = [];
  for (const x of v) {
    const s = str(x, 64);
    if (s !== null && out.length < VENDOR_IDS_MAX) out.push(s);
  }
  return out;
}

/** The first 32 hex of sha256 over a JSON array (never a delimiter-joined string). */
function idOf(parts: readonly (string | number | null)[]): string {
  return createHash("sha256").update(JSON.stringify(parts)).digest("hex").slice(0, 32);
}

const capTitle = (t: string): string =>
  t.length > TRIVY_TITLE_MAX ? t.slice(0, TRIVY_TITLE_MAX) : t;

interface ResultContext {
  readonly repo: TrivyRepoRef;
  readonly target: string;
  readonly resultType: string | null;
}

function common(
  ctx: ResultContext,
  kind: "vuln" | "misconfig",
): Record<string, TrivyMetadataValue> {
  return {
    kind,
    repo_path: ctx.repo.path,
    repo_urn: ctx.repo.urn,
    target: ctx.target,
    result_type: ctx.resultType,
  };
}

function vulnerability(ctx: ResultContext, v: unknown): TrivyFinding | null {
  if (!isObj(v)) return null;
  const id = str(field(v, "VulnerabilityID"));
  const pkg = str(field(v, "PkgName"));
  const installed = str(field(v, "InstalledVersion"));
  if (id === null || pkg === null || installed === null) return null;
  const pkgPath = str(field(v, "PkgPath"));
  return {
    externalId: idOf(["vuln", ctx.repo.path, ctx.target, id, pkg, pkgPath ?? "", installed]),
    title: capTitle(`${id} in ${pkg}`),
    metadata: {
      ...common(ctx, "vuln"),
      vulnerability_id: id,
      vendor_ids: strings(field(v, "VendorIDs")),
      pkg_name: pkg,
      pkg_path: pkgPath,
      installed_version: installed,
      fixed_version: str(field(v, "FixedVersion")),
      status: str(field(v, "Status")),
      severity: str(field(v, "Severity")),
      vuln_title: str(field(v, "Title"), TRIVY_VULN_TITLE_MAX),
      primary_url: str(field(v, "PrimaryURL")),
    },
  };
}

/** `undefined` for a misconfiguration that is not a FAIL (dropped, not malformed); null when malformed. */
function misconfiguration(ctx: ResultContext, m: unknown): TrivyFinding | null | undefined {
  if (!isObj(m)) return null;
  if (field(m, "Status") !== "FAIL") return undefined;
  const id = str(field(m, "AVDID")) ?? str(field(m, "ID"));
  if (id === null) return null;
  const cause = field(m, "CauseMetadata");
  const c: Obj = isObj(cause) ? cause : {};
  const resource = str(field(c, "Resource"));
  const startLine = line(field(c, "StartLine"));
  return {
    externalId: idOf(["misconfig", ctx.repo.path, ctx.target, id, resource ?? "", startLine]),
    title: capTitle(`${id} in ${ctx.target}`),
    metadata: {
      ...common(ctx, "misconfig"),
      misconfig_id: id,
      resource,
      start_line: startLine,
      end_line: line(field(c, "EndLine")),
      severity: str(field(m, "Severity")),
      primary_url: str(field(m, "PrimaryURL")),
      resolution: str(field(m, "Resolution"), TRIVY_RESOLUTION_MAX),
    },
  };
}

class Collector {
  readonly findings: TrivyFinding[] = [];
  skipped = 0;
  capped = false;
  private readonly seen = new Set<string>();
  constructor(private readonly max: number) {}

  add(f: TrivyFinding | null | undefined): void {
    if (f === undefined) return;
    if (f === null) {
      this.skipped += 1;
      return;
    }
    if (this.seen.has(f.externalId)) return;
    if (this.findings.length >= this.max) {
      this.capped = true;
      return;
    }
    this.seen.add(f.externalId);
    this.findings.push(f);
  }
}

function mapResult(repo: TrivyRepoRef, r: unknown, out: Collector): void {
  const target = isObj(r) ? str(field(r, "Target")) : null;
  if (!isObj(r) || target === null) {
    out.skipped += 1;
    return;
  }
  const ctx: ResultContext = { repo, target, resultType: str(field(r, "Type")) };
  const vulns = field(r, "Vulnerabilities");
  if (Array.isArray(vulns)) for (const v of vulns) out.add(vulnerability(ctx, v));
  const misconfigs = field(r, "Misconfigurations");
  if (Array.isArray(misconfigs)) for (const m of misconfigs) out.add(misconfiguration(ctx, m));
}

/**
 * Maps a report to findings. Refused (`ok: false`, the caller deletes nothing for the repository)
 * when it is not a schema-2 report object or `Results` is present but not an array (`null`
 * included: Trivy omits an empty `Results`, it never writes `null`); a report with no `Results` is a
 * clean repository. `skipped > 0` tells the caller some entries were malformed, so the report is not
 * the repository's whole finding set.
 */
export function mapTrivyReport(
  report: unknown,
  repo: TrivyRepoRef,
  maxFindings = TRIVY_MAX_FINDINGS_PER_REPO,
): TrivyMapResult {
  if (!isObj(report) || field(report, "SchemaVersion") !== SCHEMA_VERSION) {
    return { ok: false, reason: "the report is not a Trivy schema 2 JSON report" };
  }
  const results = field(report, "Results");
  if (results !== undefined && !Array.isArray(results)) {
    return { ok: false, reason: "the report's Results is not a list" };
  }
  const out = new Collector(maxFindings);
  for (const r of Array.isArray(results) ? results : []) mapResult(repo, r, out);
  return { ok: true, findings: out.findings, skipped: out.skipped, capped: out.capped };
}
