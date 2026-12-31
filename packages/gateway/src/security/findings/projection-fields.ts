/** What the projectors of every scanner share: the shape they make, and how they read an item's metadata. */

import { codeUnitCompare } from "../../util/code-unit-compare.ts";
import {
  type FindingKind,
  type FindingSeverity,
  type FindingSource,
  type FindingStatus,
  normalizeAdvisoryId,
  normalizeSeverity,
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

export type Meta = Record<string, unknown>;
export type Projector = (meta: Meta) => SecurityFindingProjection | null;

// Index access via a helper: tsc TS4111 forbids `meta.x` on an index signature while Biome useLiteralKeys forbids `meta["x"]`.
export function raw(meta: Meta, key: string): unknown {
  return meta[key];
}

export function str(meta: Meta, key: string): string | null {
  const v = meta[key];
  return typeof v === "string" && v.trim() !== "" ? v : null;
}

export function ref(prefix: string, id: string | null): string | null {
  return id === null ? null : `${prefix}:${id}`;
}

export function advisoryIdsOf(meta: Meta): readonly string[] {
  const list = raw(meta, "advisory_ids");
  const arr = Array.isArray(list) ? list : [];
  const ids = arr.filter((x): x is string => typeof x === "string" && x.trim() !== "");
  if (ids.length === 0) {
    const cve = str(meta, "cve_id");
    if (cve !== null) ids.push(cve);
  }
  return [...new Set(ids.map(normalizeAdvisoryId))].sort(codeUnitCompare);
}

export const BASE: SecurityFindingProjection = {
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

export function severityOf(source: FindingSource, meta: Meta) {
  return {
    severity: normalizeSeverity(source, raw(meta, "severity")) ?? "info",
    rawSeverity: str(meta, "severity"),
  };
}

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

export function trivyEcosystem(resultType: string | null): string | null {
  return resultType !== null && Object.hasOwn(TRIVY_ECOSYSTEMS, resultType)
    ? (TRIVY_ECOSYSTEMS[resultType] ?? null)
    : null;
}
