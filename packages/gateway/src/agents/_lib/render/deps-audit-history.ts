// `nimbus deps audit-history <pkg>` (Phase 12 slice 8, W9/W10): the per-repository version history as Markdown. The
// gateway renders it (the CLI cannot import gateway code). Every untrusted string (package, versions, PR titles and
// URLs, repository URNs, local paths, manifest paths, service ids, incident titles, gap subjects) goes through exactly
// one of the slice 7 hardening helpers. A span is never called "deployed": the bounds below say what it is.

import { utcDay } from "../../../util/utc-text.ts";
import {
  DEPS_AUDIT_REPOS_CAP,
  DEPS_AUDIT_SOURCE_LABELS,
  DEPS_AUDIT_VERSIONS_CAP,
  type DepsAuditHistory,
  type DepsAuditRepo,
  type DepsAuditVersion,
} from "../deps-audit-types.ts";
import { plural } from "./_shared.ts";
import { depsPlain, depsTitleLink } from "./deps-text.ts";

const NAME_MAX = 80;
const VERSION_MAX = 64;
const PATH_MAX = 200;
const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const GAP_SUBJECTS_SHOWN = 5;

/** The stated bounds (W9), printed with every history. Fixed text. */
export const DEPS_AUDIT_BOUNDS: readonly string[] = [
  'No deploy record per package exists, so a span is how long a version was in the merged branch ("merged PR") or in the local manifest, never how long it was deployed.',
  "Local manifest history starts with this release: a version already declared before then shows its arrival as not known.",
  "Local manifest history is kept for [index] history_retention_days (default 180 days): a version whose arrival is older than that shows as arriving before the kept history, and an entry whose index row is gone drops out of this history once its rows are pruned.",
  "The local manifest source covers npm (package.json) only, on the branch checked out at each sync.",
  "A local manifest version arrives when a sync first saw it, not when it was committed.",
  "A merged PR's version is in place until the next merged bump of the same manifest that the index holds; a change made outside a dependency-bot PR is not seen.",
  "An incident is counted when a service that owns the repository opened it within 7 days after the arrival; incidents are service-level, not file-level, and none found is not proof of no effect.",
  "A local entry the root's latest sync did not write shows as not seen at that sync, with the last sync that saw it: it was removed from the manifest, or the manifest was not read that sync (unreadable or invalid JSON, a directory that could not be listed, or past the walk's manifest count or depth cap). The index cannot tell these apart.",
  "A root whose manifests now declare nothing keeps its last entries as current: a root's latest sync is read from the dependency entries that sync wrote, so a sync that writes none (every dependency removed, or no manifest read) does not move it.",
  "A merged bump whose manifest is not known joins the repository's only manifest; when the repository's bumps name several manifests it is a timeline of its own, so it neither ends nor is ended by a bump of a named manifest.",
];

function spanText(ms: number): string {
  if (ms < HOUR) return "under an hour";
  if (ms < 2 * DAY) return `${String(Math.floor(ms / HOUR))} hours`;
  return `${String(Math.floor(ms / DAY))} days`;
}

function sourceText(v: DepsAuditVersion): string {
  const label = DEPS_AUDIT_SOURCE_LABELS[v.source];
  if (v.pr !== null) {
    return `${label} #${String(v.pr.number)} ${depsTitleLink(v.pr.title, v.pr.url)}`;
  }
  return v.manifestPath === null ? label : `${label} ${depsPlain(v.manifestPath, PATH_MAX)}`;
}

function arrivalText(v: DepsAuditVersion): string {
  if (v.arrivedAtMs !== null) return `arrived ${utcDay(v.arrivedAtMs)}`;
  return v.source === "merged_pr"
    ? "merge time not known"
    : "arrived before the kept local history";
}

function untilText(v: DepsAuditVersion): string {
  const span = v.spanMs === null ? "" : ` (${spanText(v.spanMs)})`;
  const gone = v.noLongerDeclared ? ", then its index entry was deleted" : "";
  if (v.departedAtMs !== null) return `until ${utcDay(v.departedAtMs)}${span}${gone}`;
  const seen = v.lastSeenAtMs === null ? null : utcDay(v.lastSeenAtMs);
  if (v.noLongerDeclared) {
    return seen === null
      ? "its index entry was deleted (end not known)"
      : `not seen at its root's latest sync (removed from the manifest, or the manifest was not read); last seen at the sync of ${seen}`;
  }
  const seenNote = seen === null ? "" : ` (${seen})`;
  if (v.ongoing) return `still declared at the last sync${seenNote}${span}`;
  return v.source === "merged_pr" ? "no later merged bump indexed" : "end not known";
}

function incidentsText(v: DepsAuditVersion, owned: boolean): string {
  if (v.incidents.length > 0) {
    const list = v.incidents.map(
      (i) =>
        `${depsPlain(i.service, NAME_MAX)} "${depsPlain(i.title, 120)}" opened ${utcDay(i.openedAtMs)}`,
    );
    const more = v.incidentsKnown ? "" : " (the list may be incomplete)";
    return `incidents within 7 days: ${list.join("; ")}${more}`;
  }
  if (!owned) return "incidents not checked (no service owns this repository)";
  return v.incidentsKnown ? "no incident within 7 days" : "incidents not known";
}

function versionLine(v: DepsAuditVersion, owned: boolean): string {
  const from = v.from === null ? "" : ` (from ${depsPlain(v.from, VERSION_MAX)})`;
  return `- **${depsPlain(v.version, VERSION_MAX)}**${from} · ${sourceText(v)} · ${arrivalText(v)} · ${untilText(v)} · ${incidentsText(v, owned)}`;
}

function repoHeading(r: DepsAuditRepo): string {
  if (r.repoUrn === null) {
    return `## ${depsPlain(r.root ?? "", PATH_MAX)} (local root, not linked to a repository)`;
  }
  const services =
    r.owningServices.length === 0
      ? "no owning service"
      : `${plural(r.owningServices.length, "service")}: ${r.owningServices.map((s) => depsPlain(s, NAME_MAX)).join(", ")}`;
  return `## ${depsPlain(r.repoUrn, PATH_MAX)} (${services})`;
}

function repoBlock(r: DepsAuditRepo): string[] {
  const owned = r.owningServices.length > 0;
  const lines = [repoHeading(r), "", ...r.versions.map((v) => versionLine(v, owned))];
  const hidden = r.versionsTotal - r.versions.length;
  if (hidden > 0) {
    lines.push(
      "",
      `${String(hidden)} older ${plural(hidden, "version")} not shown (at most ${String(DEPS_AUDIT_VERSIONS_CAP)} per repository).`,
    );
  }
  return lines;
}

function headLines(h: DepsAuditHistory): string[] {
  const scope = h.service === null ? "" : ` · service ${depsPlain(h.service, NAME_MAX)}`;
  const sources = Object.values(DEPS_AUDIT_SOURCE_LABELS).join("; ");
  return [
    `# Version history of ${depsPlain(h.pkg, 120)}${scope}`,
    "",
    `_Read from the local index at ${new Date(h.readAtMs).toISOString()}. Sources: ${sources}._`,
  ];
}

function readNotes(h: DepsAuditHistory): string[] {
  const notes: string[] = [];
  if (h.mergedScanTruncated) {
    notes.push(
      "- More merged dependency-bot PRs are indexed than one read takes; the oldest were not read.",
    );
  }
  if (h.localTruncated) {
    notes.push(
      "- More local manifest entries or history rows matched than one read takes; some were not read (for history, the oldest rows: a version whose arrival was cut shows as arriving before the kept history).",
    );
  }
  return [...notes, ...groupedGaps(h)];
}

/** One line per gap reason, with how many times it occurred and the first subjects (hardened), never one per version. */
function groupedGaps(h: DepsAuditHistory): string[] {
  const byReason = new Map<string, { count: number; subjects: string[] }>();
  for (const g of h.gaps) {
    const entry = byReason.get(g.reason) ?? { count: 0, subjects: [] };
    entry.count += 1;
    if (g.subject !== null && !entry.subjects.includes(g.subject)) entry.subjects.push(g.subject);
    byReason.set(g.reason, entry);
  }
  return [...byReason].map(([reason, e]) => {
    const shown = e.subjects.slice(0, GAP_SUBJECTS_SHOWN).map((s) => depsPlain(s, PATH_MAX));
    const more = e.subjects.length - shown.length;
    const tail = more > 0 ? ` and ${String(more)} more` : "";
    const list = shown.length === 0 ? "" : `: ${shown.join("; ")}${tail}`;
    const times = e.count > 1 ? ` (${String(e.count)} times)` : "";
    return `- ${reason}${times}${list}`;
  });
}

/** The history as Markdown: one section per repository (newest version first), then the bounds and any gaps. */
export function renderDepsAuditHistory(h: DepsAuditHistory): string {
  const out = headLines(h);
  if (h.repos.length === 0) {
    out.push(
      "",
      "No merged dependency-bot bump and no local manifest entry of this package is indexed.",
    );
  }
  for (const r of h.repos) out.push("", ...repoBlock(r));
  const hiddenRepos = h.reposTotal - h.repos.length;
  if (hiddenRepos > 0) {
    out.push(
      "",
      `${String(hiddenRepos)} more ${hiddenRepos === 1 ? "repository" : "repositories"} not shown (at most ${String(DEPS_AUDIT_REPOS_CAP)}).`,
    );
  }
  out.push("", "## Bounds", "", ...DEPS_AUDIT_BOUNDS.map((b) => `- ${b}`));
  const notes = readNotes(h);
  if (notes.length > 0) out.push("", "## Gaps", "", ...notes);
  return `${out.join("\n")}\n`;
}
