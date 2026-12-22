// The per-bump evidence of `## Pull requests` (U7 §1–§6), as nested list lines. Never a heading: the whole section is
// one reserved block. Each reading honours the completeness flags the assembler set: a partial read says "at least",
// a "fixes nothing" or "no finding at <to>" reading is written only when the read was complete, and a version that
// could not be compared is never shown as fixed, unfixed or clean.

import {
  DEPS_IMPORT_FILES_PER_ROOT_INDEXED,
  type DepsBumpAssessment,
  type DepsCiSummary,
  type DepsFindingRef,
  type DepsFixesSection,
  type DepsHistorySection,
  type DepsImportsSection,
  type DepsPastBump,
  type DepsTargetSection,
} from "../deps-types.ts";
import type { DepsUpstreamOutcome } from "../deps-upstream.ts";
import { isoDay, plural } from "./_shared.ts";
import { depsPlain, inertHtml } from "./deps-text.ts";

const L2 = "    ";
const L3 = "      ";
const PATH_MAX = 160;
const VERSION_MAX = 64;
const NAME_MAX = 80;

const files = (n: number): string => `${String(n)} ${plural(n, "file")}`;
const findingsN = (n: number): string => `${String(n)} ${plural(n, "finding")}`;

/** `GHSA-…, CVE-… (high)`, each id hardened. */
function findingLabel(f: DepsFindingRef): string {
  const ids =
    f.advisoryIds.length === 0
      ? "no advisory id"
      : f.advisoryIds.map((a) => depsPlain(a, 128)).join(", ");
  return `${ids} (${depsPlain(f.severity, 16)})`;
}

function findingList(fs: readonly DepsFindingRef[]): string {
  return fs.map(findingLabel).join("; ");
}

function notComparableNote(n: number): string {
  return n === 0 ? "" : `; ${findingsN(n)} could not be compared (see Gaps)`;
}

// ---- §1 ----

function importsLines(s: DepsImportsSection, repo: string): string[] {
  if (s.status === "no_import_data") {
    return [
      `${L2}- Your code: no import data for this ecosystem (JavaScript/TypeScript and Python only).`,
    ];
  }
  const where =
    s.scope === "linked"
      ? "in the checkout linked to this repository"
      : `elsewhere in your indexed code (no local checkout linked to ${depsPlain(repo, NAME_MAX)})`;
  if (s.total === 0) return [`${L2}- Your code, ${where}: ${zeroImports(s)}`];
  const count = s.partial ? `at least ${files(s.total)}` : files(s.total);
  const more = s.total > s.files.length ? ` (showing ${String(s.files.length)})` : "";
  const list = s.files.map((f) => {
    const owner = f.owner === null ? "no owner recorded" : `owner ${depsPlain(f.owner, NAME_MAX)}`;
    return `${L3}- ${depsPlain(f.path, PATH_MAX)} · ${owner}`;
  });
  const verb = s.total === 1 && !s.partial ? "imports" : "import";
  return [`${L2}- Your code, ${where}: ${count} ${verb} it${more}.`, ...list];
}

function zeroImports(s: Extract<DepsImportsSection, { status: "searched" }>): string {
  const none =
    s.scope === "linked" && !s.linkedRootsHaveImportData
      ? "the linked checkout has no import data indexed."
      : `no indexed file imports it (at most ${String(DEPS_IMPORT_FILES_PER_ROOT_INDEXED)} files per folder are read).`;
  return `${none}${declaredIn(s)}`;
}

/** The manifests that declare the package, when any do: the evidence left when no import is indexed. */
function declaredIn(s: Extract<DepsImportsSection, { status: "searched" }>): string {
  if (s.declaredIn.length === 0) return "";
  const some = s.declaredInPartial ? "some of the manifests that declare it: " : "";
  return ` Declared in ${some}${s.declaredIn.map((p) => depsPlain(p, PATH_MAX)).join(", ")}.`;
}

// ---- §2 / §3 ----

function fixesLine(s: DepsFixesSection, from: string): string {
  const head = `${L2}- What it fixes:`;
  if (s.status === "not_matched") {
    return s.why === "ecosystem_unknown"
      ? `${head} not known; the ecosystem is unknown, so security findings were not matched.`
      : `${head} not known; the bump names no current version.`;
  }
  const parts: string[] = [];
  if (s.fixed.length > 0)
    parts.push(`fixes ${findingsN(s.fixed.length)} open at ${from}: ${findingList(s.fixed)}`);
  else if (s.complete) parts.push(`fixes no open finding indexed at ${from} on this repository`);
  else if (!s.fromComparable) parts.push(`not known; ${from} is not one readable version`);
  else parts.push("not known");
  if (s.notFixed.length > 0) {
    parts.push(
      `${findingsN(s.notFixed.length)} open at ${from} ${s.notFixed.length === 1 ? "stays" : "stay"} unfixed: ${findingList(s.notFixed)}`,
    );
  }
  return `${head} ${parts.join("; ")}${notComparableNote(s.notComparable)}.`;
}

function targetLine(s: DepsTargetSection, to: string): string {
  const head = `${L2}- Known about ${to}:`;
  if (s.status === "not_matched") {
    return `${head} not known; the ecosystem is unknown, so security findings were not matched.`;
  }
  if (s.findings.length > 0) {
    return `${head} ${findingsN(s.findings.length)} indexed at it: ${findingList(s.findings)}${notComparableNote(s.notComparable)}.`;
  }
  if (s.complete) return `${head} No finding is indexed at ${to}. That does not mean it is clean.`;
  if (!s.toComparable) return `${head} not known; ${to} is not one readable version.`;
  return `${head} not known${notComparableNote(s.notComparable)}.`;
}

// ---- §4 ----

export function ciText(ci: DepsCiSummary): string {
  const runs = `${String(ci.runs)} ${plural(ci.runs, "workflow")}`;
  const cut = ci.complete ? "" : ", run read truncated";
  return `${ci.state} (${runs}${cut})`;
}

function pastIncidents(p: DepsPastBump): string {
  if (p.incidents.length > 0) {
    const list = p.incidents.map(
      (i) =>
        `${depsPlain(i.service, NAME_MAX)} "${depsPlain(i.title, 120)}" opened ${isoDay(i.openedAtMs)}`,
    );
    return `incidents within 7 days: ${list.join("; ")}`;
  }
  if (p.mergedAt === null || !p.incidentsComplete) return "incidents not known";
  if (p.owningServices.length === 0)
    return "incidents not checked (no service owns this repository)";
  return "no incident within 7 days";
}

function pastReverts(p: DepsPastBump): string {
  if (p.reverts.length > 0) {
    const refs = p.reverts.map((r) => `#${String(r.number)}`).join(", ");
    return `reverted by ${refs}`;
  }
  return p.revertsComplete ? "no revert indexed" : "reverts not known";
}

function pastLine(p: DepsPastBump): string {
  const from = p.from === null ? "?" : depsPlain(p.from, VERSION_MAX);
  const merged = p.mergedAt === null ? "merge time unknown" : `merged ${isoDay(p.mergedAt)}`;
  const ci = p.ci === null ? "past CI not known" : `CI ${ciText(p.ci)}`;
  return `${L3}- ${depsPlain(p.repo, NAME_MAX)}#${String(p.number)} ${from} → ${depsPlain(p.to, VERSION_MAX)}, ${merged} · ${pastReverts(p)} · ${pastIncidents(p)} · ${ci}`;
}

function historyLines(h: DepsHistorySection): string[] {
  if (h.past.length === 0) {
    const none = h.totalIsLowerBound
      ? "no past merged bump found in the indexed PRs read (the read was truncated)."
      : "no past merged bump of this package is indexed.";
    return [`${L2}- Your history: ${none}`];
  }
  const total = h.totalIsLowerBound ? `at least ${String(h.total)}` : String(h.total);
  const shown = h.total > h.past.length ? ` (showing ${String(h.past.length)})` : "";
  return [
    `${L2}- Your history: ${total} past merged ${plural(h.total, "bump")}${shown}:`,
    ...h.past.map(pastLine),
  ];
}

// ---- §6 ----

/** The reader already hardened the summary and each issue link (U4); only the HTML escape is added here. */
function upstreamLines(u: DepsUpstreamOutcome | null): string[] {
  if (u === null) return [`${L2}- Upstream issues: not read.`];
  if (u.kind === "gap") return [`${L2}- Upstream issues: ${u.reason}.`];
  const head = `${L2}- Upstream issues in ${depsPlain(u.repo, NAME_MAX)}: ${inertHtml(u.summary)}.`;
  return [
    head,
    ...u.issues.map(
      (i) => `${L3}- ${inertHtml(i.titleMarkdown)} · updated ${inertHtml(i.updatedAt)}`,
    ),
  ];
}

// ---- one bump ----

export function scoreText(score: number | null): string {
  return score === null ? "score unknown" : `score ${score.toFixed(2)}`;
}

export function bumpLines(b: DepsBumpAssessment, repo: string): string[] {
  const { bump } = b;
  const from = bump.from === null ? "?" : depsPlain(bump.from, VERSION_MAX);
  const to = depsPlain(bump.to, VERSION_MAX);
  const eco = bump.ecosystem === null ? "ecosystem unknown" : depsPlain(bump.ecosystem, 24);
  const jump = b.jump ?? "jump unknown";
  const manifest = bump.manifestPath === null ? "" : ` · ${depsPlain(bump.manifestPath, PATH_MAX)}`;
  return [
    `  - **${depsPlain(bump.package, 120)}** ${from} → ${to} (${eco}, ${jump})${manifest} · ${scoreText(b.risk.score)}`,
    ...importsLines(b.imports, repo),
    fixesLine(b.fixes, from),
    targetLine(b.target, to),
    ...historyLines(b.history),
    ...upstreamLines(b.upstream),
  ];
}
