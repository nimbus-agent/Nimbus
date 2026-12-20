/**
 * The scope and sections 1–3 of `nimbus deps update` (Phase 12 slice 7, U6/U7): which open dependency-bot PRs are
 * assessed, the user's code that imports the package, what the bump fixes, and what is known at the target version.
 * Pure over {@link DepsReaders} (and the finding groups they return). Every missing piece is a {@link DepsGap} with a
 * fixed reason; a version the comparator cannot read is counted as not comparable, never as fixed, unfixed or equal.
 */
import type { FindingGroup } from "../../security/findings/finding-query.ts";
import { normalizePackage } from "../../security/findings/normalize.ts";
import type { ServiceView } from "../../servicecatalog/service-view.ts";
import { codeUnitCompare } from "../../util/code-unit-compare.ts";
import type { DepsCodeImport, DepsReaders } from "./deps-queries.ts";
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

/**
 * The `--service` id resolved against the service views, or the refusal. The IPC handler calls it before any work, so
 * an unknown or ambiguous id is `-32602` there (as `agents.security` does); {@link selectDepsScope} calls it again.
 */
export function resolveDepsService(
  views: readonly ServiceView[],
  service: string,
):
  | { readonly ok: true; readonly view: ServiceView }
  | { readonly ok: false; readonly message: string } {
  const found = findService(views, service.trim());
  const shown = hardenedPlain(service, 64);
  if (found === "ambiguous") {
    return {
      ok: false,
      message: `service '${shown}' matches more than one service by case; use the exact id`,
    };
  }
  return found === null
    ? { ok: false, message: `unknown service '${shown}'` }
    : { ok: true, view: found };
}

type PrVerdict = "keep" | "skip" | "unreadable" | "unparsed";

/** Whether one open bot PR is in scope: unreadable, out of the service's repos, unparsed, or kept by `<pkg>`. */
function classifyScopePr(
  p: DepsPrRow,
  repos: ReadonlySet<string> | null,
  pkg: string | undefined,
): PrVerdict {
  if (p.repo === "" || p.number === 0) return "unreadable";
  if (repos !== null && !repos.has(`github:${p.repo}`.toLowerCase())) return "skip";
  if (p.kind === "maintenance") return pkg === undefined ? "keep" : "skip";
  if (p.bumps === null || p.bumps.length === 0) return "unparsed";
  return pkg === undefined || p.bumps.some((bmp) => bumpMatchesPkg(bmp, pkg)) ? "keep" : "skip";
}

/** Open bot PRs in scope: the `<pkg>` and `--service` filters apply BEFORE the {@link DEPS_PR_CAP} cap. */
export function selectDepsScope(
  readers: DepsReaders,
  input: { readonly pkg?: string; readonly service?: string },
): DepsScopeSelection {
  let repos: ReadonlySet<string> | null = null;
  let serviceId: string | null = null;
  if (input.service !== undefined) {
    const found = resolveDepsService(readers.serviceViews(), input.service);
    if (!found.ok) return found;
    repos = new Set(found.view.repos.map((r) => r.toLowerCase()));
    serviceId = found.view.id;
  }
  const pkg = input.pkg?.trim();
  const scan = readers.openBotPrs();
  const gaps: DepsGap[] = [];
  if (scan.truncated) gaps.push(depsGap("scan_cap"));
  const kept: DepsPrRow[] = [];
  let unreadable = 0;
  for (const p of scan.rows) {
    const verdict = classifyScopePr(p, repos, pkg);
    if (verdict === "keep") kept.push(p);
    else if (verdict === "unreadable") unreadable += 1;
    else if (verdict === "unparsed") gaps.push(depsGap("pr_unparsed", prSubject(p)));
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

const cmp = codeUnitCompare;

const pipName = (s: string): string => s.toLowerCase().replaceAll(/[-_.]+/g, "-");

/** The comparison key of a module or package name in an ecosystem that has import data; null otherwise. */
function importKey(ecosystem: string, name: string): string | null {
  if (ecosystem === "npm") return name;
  if (ecosystem === "pip") return pipName(name);
  return null;
}

/**
 * Whether an import names the package. npm: the exact root package name. pip: both sides lower-cased with `[-_.]+`
 * collapsed to `-` (stated bound: an import name is not a distribution name, so `PIL` never matches `pillow`).
 */
export function importModuleMatches(ecosystem: string, module: string, pkg: string): boolean {
  const k = importKey(ecosystem, pkg);
  return k !== null && importKey(ecosystem, module) === k;
}

type ImportIndex = ReadonlyMap<string, readonly DepsCodeImport[]>;
/** Per read result and ecosystem: module key → importing files, built once (a brief re-asks per bump). */
const importIndexes = new WeakMap<readonly DepsCodeImport[], Map<string, ImportIndex>>();

function importIndex(rows: readonly DepsCodeImport[], eco: string): ImportIndex {
  let byEco = importIndexes.get(rows);
  if (byEco === undefined) {
    byEco = new Map();
    importIndexes.set(rows, byEco);
  }
  const hit = byEco.get(eco);
  if (hit !== undefined) return hit;
  const index = new Map<string, DepsCodeImport[]>();
  for (const row of rows) {
    // The producer reads a `.py` file for Python imports and every other code file for JS/TS ones: a row is
    // indexed for its own ecosystem only, so an npm `redis` never counts `app.py`'s Python `redis`.
    if (isPythonSource(row.file) !== (eco === "pip")) continue;
    for (const k of new Set(row.modules.flatMap((m) => importKey(eco, m) ?? []))) {
      const list = index.get(k) ?? [];
      list.push(row);
      index.set(k, list);
    }
  }
  byEco.set(eco, index);
  return index;
}

const IMPORT_ECOSYSTEMS: ReadonlySet<string> = new Set(["npm", "pip"]);

/** Whether an indexed import row comes from a Python source (the producer's own `.py` test). */
function isPythonSource(file: string): boolean {
  return file.toLowerCase().endsWith(".py");
}

export function importsSection(
  readers: DepsReaders,
  bump: DepsBump,
  prRepo: string,
): { readonly section: DepsImportsSection; readonly gaps: readonly DepsGap[] } {
  const eco = bump.ecosystem?.toLowerCase() ?? null;
  const key = eco === null ? null : importKey(eco, bump.package);
  if (eco === null || key === null || !IMPORT_ECOSYSTEMS.has(eco)) {
    return {
      section: { status: "no_import_data" },
      gaps: [depsGap("imports_no_data", bump.package)],
    };
  }
  const roots = readers.rootsForRepo(prRepo);
  const linked = roots.length > 0;
  const imports = readers.codeImports(linked ? roots : null);
  const hits = [...(importIndex(imports.rows, eco).get(key) ?? [])].sort(
    (a, b) => cmp(a.repoRoot, b.repoRoot) || cmp(a.file, b.file),
  );
  const files = hits.slice(0, DEPS_IMPORT_FILES_CAP).map((h) => ({
    repoRoot: h.repoRoot,
    path: h.file,
    owner: readers.fileOwner(h.repoRoot, h.file),
  }));
  const declared =
    eco === "npm" && linked && hits.length === 0
      ? readers.declaredIn(roots, bump.package)
      : { rows: [], truncated: false };
  const gaps: DepsGap[] = [];
  if (!linked) gaps.push(depsGap("imports_no_linked_root", prRepo));
  if (imports.truncated) gaps.push(depsGap("imports_truncated", bump.package, hits.length));
  if (declared.truncated) gaps.push(depsGap("declared_truncated", bump.package));
  return {
    section: {
      status: "searched",
      scope: linked ? "linked" : "all_roots",
      files,
      total: hits.length,
      partial: imports.truncated,
      declaredIn: declared.rows,
      declaredInPartial: declared.truncated,
      linkedRootsHaveImportData: linked && imports.rows.length > 0,
    },
    gaps,
  };
}

// ---- §2 What this bump fixes, §3 what is known at the target --------------------------------------------------------

type Member = FindingGroup["members"][number];

function refOf(
  g: FindingGroup,
  member: Member | undefined,
  fixedVersion: string | null,
): DepsFindingRef {
  const ids = [...new Set(g.members.flatMap((m) => m.advisoryIds))]
    .sort(cmp)
    .slice(0, ADVISORY_IDS_PER_FINDING)
    .map((a) => (a.length > ADVISORY_ID_MAX ? a.slice(0, ADVISORY_ID_MAX) : a));
  return {
    advisoryIds: ids,
    severity: g.severity,
    packageVersion: member?.packageVersion ?? null,
    fixedVersion,
    repoUrn: g.effectiveRepoUrn,
  };
}

type Keyed = { readonly group: FindingGroup; readonly members: readonly Member[] };
const groupIndexes = new WeakMap<readonly FindingGroup[], Map<string, Keyed[]>>();

/** Groups with a member of the package key, and those members; indexed once per finding read. */
function groupsOf(groups: readonly FindingGroup[], key: string): readonly Keyed[] {
  let index = groupIndexes.get(groups);
  if (index === undefined) {
    index = new Map();
    for (const g of groups) {
      const byKey = new Map<string, Member[]>();
      for (const m of g.members) {
        if (m.packageKey === null) continue;
        byKey.set(m.packageKey, [...(byKey.get(m.packageKey) ?? []), m]);
      }
      for (const [k, members] of byKey)
        index.set(k, [...(index.get(k) ?? []), { group: g, members }]);
    }
    groupIndexes.set(groups, index);
  }
  return index.get(key) ?? [];
}

/**
 * Members of one group at `version` (each member judged on its OWN version: scanners can disagree), and whether any
 * member's version could not be compared.
 */
function membersAt(
  eco: string,
  members: readonly Member[],
  version: string,
): { readonly at: readonly Member[]; readonly unreadable: boolean } {
  const at: Member[] = [];
  let unreadable = false;
  for (const m of members) {
    const c = m.packageVersion === null ? null : compareVersions(eco, m.packageVersion, version);
    if (c === null) unreadable = true;
    else if (c === 0) at.push(m);
  }
  return { at, unreadable };
}

type FixVerdict = {
  readonly kind: "fixed" | "not_fixed" | "not_comparable";
  readonly fix: string | null;
};

/** A group at `from` is fixed when any of its members at `from` lists a fix the bump reaches (U5). */
function fixVerdict(eco: string, at: readonly Member[], from: string, to: string): FixVerdict {
  let unreadable: string | null = null;
  let listed: string | null = null;
  for (const m of at) {
    if (m.fixedVersion === null) continue;
    listed ??= m.fixedVersion;
    const v = isFixedByBump(eco, m.fixedVersion, from, to);
    if (v === true) return { kind: "fixed", fix: m.fixedVersion };
    if (v === null) unreadable ??= m.fixedVersion;
  }
  if (unreadable !== null) return { kind: "not_comparable", fix: unreadable };
  return { kind: "not_fixed", fix: listed };
}

/** The findings on one repository at `from`, split by whether the bump fixes them, and the count not comparable. */
function splitFixes(
  groups: readonly FindingGroup[],
  key: string,
  b: {
    readonly ecosystem: string;
    readonly from: string;
    readonly to: string;
    readonly repoUrn: string;
  },
): { fixed: DepsFindingRef[]; notFixed: DepsFindingRef[]; notComparable: number } {
  const fixed: DepsFindingRef[] = [];
  const notFixed: DepsFindingRef[] = [];
  let notComparable = 0;
  for (const { group, members } of groupsOf(groups, key)) {
    if (group.effectiveRepoUrn !== b.repoUrn) continue;
    const { at, unreadable } = membersAt(b.ecosystem, members, b.from);
    if (at.length === 0) {
      if (unreadable) notComparable += 1;
      continue;
    }
    const v = fixVerdict(b.ecosystem, at, b.from, b.to);
    if (v.kind === "not_comparable") notComparable += 1;
    else (v.kind === "fixed" ? fixed : notFixed).push(refOf(group, at[0], v.fix));
  }
  return { fixed, notFixed, notComparable };
}

/**
 * Open findings on the PR's repo at `from`, split by whether the bump reaches a listed fix (U5's comma-list rule).
 * A null ecosystem or `from` is `not_matched`; an unreadable version is counted, never classified. A group none of
 * whose members is at `from` but one of which is unreadable is counted as not comparable (it might be at `from`).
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
  const { fixed, notFixed, notComparable } = splitFixes(groups, key, {
    ecosystem: bump.ecosystem,
    from: bump.from,
    to: bump.to,
    repoUrn: `github:${prRepo}`.toLowerCase(),
  });
  const fromComparable = compareVersions(bump.ecosystem, bump.from, bump.from) !== null;
  // The finding read itself (`listFindingGroups`) is uncapped, so only comparability can leave it incomplete.
  return {
    status: "matched",
    fixed,
    notFixed,
    notComparable,
    fromComparable,
    complete: fromComparable && notComparable === 0,
  };
}

/**
 * Findings in ANY repo at `to`. `complete` is true only when `to` is readable and every finding's version could be
 * compared; only then may an empty list be written as "No finding is indexed at <to>" (never "clean").
 */
export function targetSection(groups: readonly FindingGroup[], bump: DepsBump): DepsTargetSection {
  const key = bump.ecosystem === null ? null : normalizePackage(bump.ecosystem, bump.package);
  if (bump.ecosystem === null || key === null) {
    return { status: "not_matched", why: "ecosystem_unknown" };
  }
  const toComparable = compareVersions(bump.ecosystem, bump.to, bump.to) !== null;
  const findings: DepsFindingRef[] = [];
  let notComparable = 0;
  for (const { group, members } of groupsOf(groups, key)) {
    const { at, unreadable } = membersAt(bump.ecosystem, members, bump.to);
    const first = at[0];
    if (first !== undefined) {
      findings.push(refOf(group, first, first.fixedVersion));
    } else if (unreadable) notComparable += 1;
  }
  // The finding read itself (`listFindingGroups`) is uncapped, so only comparability can leave it incomplete.
  return {
    status: "matched",
    findings,
    notComparable,
    toComparable,
    complete: toComparable && notComparable === 0,
  };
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
  if (fixes.status === "matched" && !fixes.fromComparable) {
    out.push(depsGap("from_not_comparable", subject));
  }
  if (target.status === "matched" && !target.toComparable) {
    out.push(depsGap("target_not_comparable", subject));
  }
  return out;
}
