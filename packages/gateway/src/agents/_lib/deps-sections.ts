/**
 * The scope and sections 1–3 of `nimbus deps update` (Phase 12 slice 7, U6/U7): which open dependency-bot PRs are
 * assessed, the user's code that imports the package, what the bump fixes, and what is known at the target version.
 * Pure over {@link DepsReaders} (and the finding groups they return). Every missing piece is a {@link DepsGap} with a
 * fixed reason; a version the comparator cannot read is counted as not comparable, never as fixed, unfixed or equal.
 */
import type { FindingGroup } from "../../security/findings/finding-query.ts";
import { normalizePackage } from "../../security/findings/normalize.ts";
import type { ServiceView } from "../../servicecatalog/service-view.ts";
import type { DepsReaders } from "./deps-queries.ts";
import {
  DEPS_GAP_REASONS,
  DEPS_IMPORT_FILES_CAP,
  DEPS_PR_CAP,
  type DepsBump,
  type DepsFindingRef,
  type DepsFixesSection,
  type DepsGap,
  type DepsGapCode,
  type DepsImportsSection,
  type DepsPrRow,
  type DepsTargetSection,
} from "./deps-types.ts";
import { compareVersions, isFixedByBump } from "./deps-version.ts";
import { hardenedPlain } from "./render.ts";

const ADVISORY_ID_MAX = 128;
const ADVISORY_IDS_PER_FINDING = 10;

export function depsGap(
  code: DepsGapCode,
  subject: string | null = null,
  count: number | null = null,
): DepsGap {
  return { code, reason: DEPS_GAP_REASONS[code], subject, count };
}

export const prSubject = (p: { readonly repo: string; readonly number: number }): string =>
  `${p.repo}#${p.number}`;

// ---- Scope (U6) -----------------------------------------------------------------------------------------------------

export type DepsScopeSelection =
  | {
      readonly ok: true;
      /** At most {@link DEPS_PR_CAP}, newest first. */
      readonly prs: readonly DepsPrRow[];
      /** PRs that passed the filters, before the cap. */
      readonly matched: number;
      readonly service: string | null;
      readonly gaps: readonly DepsGap[];
    }
  | { readonly ok: false; readonly message: string };

/** `<pkg>` matches a bump when both normalize to the same key under the bump's ecosystem (U6). */
export function bumpMatchesPkg(bump: DepsBump, pkg: string): boolean {
  if (bump.ecosystem === null) return bump.package.toLowerCase() === pkg.trim().toLowerCase();
  const key = normalizePackage(bump.ecosystem, bump.package);
  return key !== null && key === normalizePackage(bump.ecosystem, pkg);
}

function findService(views: readonly ServiceView[], id: string): ServiceView | "ambiguous" | null {
  const exact = views.find((v) => v.id === id);
  if (exact !== undefined) return exact;
  const folded = views.filter((v) => v.id.toLowerCase() === id.toLowerCase());
  return folded.length > 1 ? "ambiguous" : (folded[0] ?? null);
}

/** Open bot PRs in scope: the `<pkg>` and `--service` filters apply BEFORE the {@link DEPS_PR_CAP} cap. */
export function selectDepsScope(
  readers: DepsReaders,
  input: { readonly pkg?: string; readonly service?: string },
): DepsScopeSelection {
  let repos: ReadonlySet<string> | null = null;
  let serviceId: string | null = null;
  if (input.service !== undefined) {
    const found = findService(readers.serviceViews(), input.service.trim());
    const shown = hardenedPlain(input.service, 64);
    if (found === "ambiguous") {
      return {
        ok: false,
        message: `service '${shown}' matches more than one service by case; use the exact id`,
      };
    }
    if (found === null) return { ok: false, message: `unknown service '${shown}'` };
    repos = new Set(found.repos.map((r) => r.toLowerCase()));
    serviceId = found.id;
  }
  const pkg = input.pkg?.trim();
  const scan = readers.openBotPrs();
  const gaps: DepsGap[] = [];
  if (scan.truncated) gaps.push(depsGap("scan_cap"));
  const kept: DepsPrRow[] = [];
  let unreadable = 0;
  for (const p of scan.rows) {
    if (p.repo === "" || p.number === 0) {
      unreadable += 1;
      continue;
    }
    if (repos !== null && !repos.has(`github:${p.repo}`.toLowerCase())) continue;
    if (p.kind === "maintenance") {
      if (pkg === undefined) kept.push(p);
      continue;
    }
    if (p.bumps === null || p.bumps.length === 0) {
      gaps.push(depsGap("pr_unparsed", prSubject(p)));
      continue;
    }
    if (pkg === undefined || p.bumps.some((bmp) => bumpMatchesPkg(bmp, pkg))) kept.push(p);
  }
  if (unreadable > 0) gaps.push(depsGap("pr_unreadable", null, unreadable));
  if (kept.length > DEPS_PR_CAP) gaps.push(depsGap("pr_cap", null, kept.length - DEPS_PR_CAP));
  return {
    ok: true,
    prs: kept.slice(0, DEPS_PR_CAP),
    matched: kept.length,
    service: serviceId,
    gaps,
  };
}

// ---- §1 Your code that uses it --------------------------------------------------------------------------------------

const pipName = (s: string): string => s.toLowerCase().replaceAll(/[-_.]+/g, "-");

/**
 * Whether an import names the package. npm: the exact root package name. pip: both sides lower-cased with `[-_.]+`
 * collapsed to `-` (stated bound: an import name is not a distribution name, so `PIL` never matches `pillow`).
 */
export function importModuleMatches(ecosystem: string, module: string, pkg: string): boolean {
  if (ecosystem === "npm") return module === pkg;
  if (ecosystem === "pip") return pipName(module) === pipName(pkg);
  return false;
}

const IMPORT_ECOSYSTEMS: ReadonlySet<string> = new Set(["npm", "pip"]);

export function importsSection(
  readers: DepsReaders,
  bump: DepsBump,
  prRepo: string,
): { readonly section: DepsImportsSection; readonly gaps: readonly DepsGap[] } {
  const eco = bump.ecosystem?.toLowerCase() ?? null;
  if (eco === null || !IMPORT_ECOSYSTEMS.has(eco)) {
    return {
      section: { status: "no_import_data" },
      gaps: [depsGap("imports_no_data", bump.package)],
    };
  }
  const roots = readers.rootsForRepo(prRepo);
  const linked = roots.length > 0;
  const imports = readers.codeImports(linked ? roots : null);
  const hits = imports
    .filter((i) => i.modules.some((m) => importModuleMatches(eco, m, bump.package)))
    .sort((a, b) => cmp(a.repoRoot, b.repoRoot) || cmp(a.file, b.file));
  const files = hits.slice(0, DEPS_IMPORT_FILES_CAP).map((h) => ({
    repoRoot: h.repoRoot,
    path: h.file,
    owner: readers.fileOwner(h.repoRoot, h.file),
  }));
  const declaredIn =
    eco === "npm" && linked && hits.length === 0 ? readers.declaredIn(roots, bump.package) : [];
  return {
    section: {
      status: "searched",
      scope: linked ? "linked" : "all_roots",
      files,
      total: hits.length,
      declaredIn,
      linkedRootsHaveImportData: linked && imports.length > 0,
    },
    gaps: linked ? [] : [depsGap("imports_no_linked_root", prRepo)],
  };
}

const cmp = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

// ---- §2 What this bump fixes, §3 what is known at the target --------------------------------------------------------

function refOf(g: FindingGroup, key: string): DepsFindingRef {
  const member = g.members.find((m) => m.packageKey === key);
  const ids = [...new Set(g.members.flatMap((m) => m.advisoryIds))]
    .sort(cmp)
    .slice(0, ADVISORY_IDS_PER_FINDING)
    .map((a) => (a.length > ADVISORY_ID_MAX ? a.slice(0, ADVISORY_ID_MAX) : a));
  return {
    advisoryIds: ids,
    severity: g.severity,
    packageVersion: member?.packageVersion ?? null,
    fixedVersion: g.members.find((m) => m.fixedVersion !== null)?.fixedVersion ?? null,
    repoUrn: g.effectiveRepoUrn,
  };
}

const groupsOf = (groups: readonly FindingGroup[], key: string): FindingGroup[] =>
  groups.filter((g) => g.members.some((m) => m.packageKey === key));

/**
 * Open findings on the PR's repo at `from`, split by whether the bump reaches a listed fix (U5's comma-list rule).
 * A null ecosystem or `from` is `not_matched`; an unreadable version is counted, never classified.
 */
export function fixesSection(
  groups: readonly FindingGroup[],
  bump: DepsBump,
  prRepo: string,
): DepsFixesSection {
  if (bump.ecosystem === null) return { status: "not_matched", why: "ecosystem_unknown" };
  if (bump.from === null) return { status: "not_matched", why: "from_unknown" };
  const key = normalizePackage(bump.ecosystem, bump.package);
  if (key === null) return { status: "not_matched", why: "ecosystem_unknown" };
  const repoUrn = `github:${prRepo}`.toLowerCase();
  const fixed: DepsFindingRef[] = [];
  const notFixed: DepsFindingRef[] = [];
  let notComparable = 0;
  for (const g of groupsOf(groups, key)) {
    if (g.effectiveRepoUrn !== repoUrn) continue;
    const ref = refOf(g, key);
    const at =
      ref.packageVersion === null
        ? null
        : compareVersions(bump.ecosystem, ref.packageVersion, bump.from);
    if (at === null) {
      notComparable += 1;
      continue;
    }
    if (at !== 0) continue;
    if (ref.fixedVersion === null) {
      notFixed.push(ref);
      continue;
    }
    const isFixed = isFixedByBump(bump.ecosystem, ref.fixedVersion, bump.from, bump.to);
    if (isFixed === null) notComparable += 1;
    else (isFixed ? fixed : notFixed).push(ref);
  }
  return { status: "matched", fixed, notFixed, notComparable };
}

/** Findings in ANY repo at `to`. None found means "no finding is indexed at <to>", never "clean". */
export function targetSection(groups: readonly FindingGroup[], bump: DepsBump): DepsTargetSection {
  const key = bump.ecosystem === null ? null : normalizePackage(bump.ecosystem, bump.package);
  if (bump.ecosystem === null || key === null) {
    return { status: "not_matched", why: "ecosystem_unknown" };
  }
  const findings: DepsFindingRef[] = [];
  let notComparable = 0;
  for (const g of groupsOf(groups, key)) {
    const ref = refOf(g, key);
    const at =
      ref.packageVersion === null
        ? null
        : compareVersions(bump.ecosystem, ref.packageVersion, bump.to);
    if (at === null) notComparable += 1;
    else if (at === 0) findings.push(ref);
  }
  return { status: "matched", findings, notComparable };
}

/** The Gaps sections 2 and 3 leave, for one bump. */
export function findingGaps(
  subject: string,
  fixes: DepsFixesSection,
  target: DepsTargetSection,
): DepsGap[] {
  if (fixes.status === "not_matched" && fixes.why === "ecosystem_unknown") {
    return [depsGap("findings_ecosystem_unknown", subject)];
  }
  const out: DepsGap[] = [];
  if (fixes.status === "not_matched") out.push(depsGap("findings_from_unknown", subject));
  const n =
    (fixes.status === "matched" ? fixes.notComparable : 0) +
    (target.status === "matched" ? target.notComparable : 0);
  if (n > 0) out.push(depsGap("findings_not_comparable", subject, n));
  return out;
}
