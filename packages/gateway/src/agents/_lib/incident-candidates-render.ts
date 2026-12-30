/**
 * The deployments that may matter to an incident, as one Markdown block for every reader. Live, never part of the
 * stored record: what happened to a deployment afterwards changes. Every text of a tool is hardened; no model
 * touches it, and it holds no number that says how likely a cause is.
 */

import type { Undone } from "../../incident/candidate-undone.ts";
import { reasonLine } from "../../incident/candidate-words.ts";
import type {
  CandidateReason,
  ChangeCandidate,
  CiView,
} from "../../incident/incident-record-types.ts";
import type {
  CandidatesUnavailable,
  OwnerMark,
  RecordCandidates,
} from "../../incident/record-candidates.ts";
import { plain, utcLabel } from "./incident-render.ts";
import { hardenedTitleLink } from "./render.ts";

export const CANDIDATES_HEADING = "## Deployments that may matter";

export const ONLY_TIMING = "Timing only, not a proven cause.";
const NONE_THEN = "_No deployment started in the window before the alert._";
/** The settings or the rows may have changed since: the record itself can still name one. */
const NONE_NOW = "_The index holds no deployment of that window now._";

const undoneOf = (read: RecordCandidates, c: ChangeCandidate): readonly Undone[] =>
  read.undone[c.deployment.id] ?? [];

/** Undone before the alert speaks against a deployment; only afterwards it is more than timing. */
const undoneAfterwards = (read: RecordCandidates, c: ChangeCandidate): boolean =>
  undoneOf(read, c).some((u) => u.atMs >= read.openedAtMs);

function minutesFrom(openedAtMs: number, atMs: number): string {
  const minutes = String(Math.floor(Math.abs(atMs - openedAtMs) / 60_000));
  return `${minutes} min ${atMs >= openedAtMs ? "after" : "before"} the alert`;
}

function undoneText(u: Undone, openedAtMs: number): string {
  const when = minutesFrom(openedAtMs, u.atMs);
  switch (u.by) {
    case "nimbus_rollback":
      return `Undone ${when}, Nimbus ran a rollback of it (proposal \`${plain(u.proposalId)}\`)`;
    case "redeployment":
      return `Undone ${when}, an earlier commit was deployed again: ${hardenedTitleLink(u.title, u.url)}`;
    case "revert":
      return `Its revert was merged ${when}: ${hardenedTitleLink(u.title, u.url)}`;
  }
}

/** The records that a reason rests on, as links. */
function sourcesOf(r: CandidateReason, ci: CiView | null): string {
  if (r.code === "ci_run_failed" && ci !== null) return `: ${hardenedTitleLink(ci.title, ci.url)}`;
  if (r.code !== "new_errors_after_start") return "";
  const more = r.total - r.errors.length;
  const links = r.errors.map((e) => hardenedTitleLink(e.title, e.url)).join(", ");
  return more > 0 ? `: ${links} and ${String(more)} more` : `: ${links}`;
}

/** Not when a reason names the run already. */
function ciText({ ci, reasons }: ChangeCandidate): string[] {
  if (ci === null || reasons.some((r) => r.code === "ci_run_failed")) return [];
  const ended = ci.conclusion === null ? "" : `, ${plain(ci.conclusion)}`;
  return [`CI run: ${hardenedTitleLink(ci.title, ci.url)}${ended}`];
}

/** "on <time>", and the version it was made on when the record has changed since. */
function markedOn(m: OwnerMark): string {
  const version = m.olderVersion ? `, on version ${String(m.recordVersion)} of this record` : "";
  return `on ${utcLabel(m.decidedAtMs)}${version}`;
}

const isMarked = (read: RecordCandidates, c: ChangeCandidate): boolean =>
  read.mark?.verdict === "deployment" && read.mark.deploymentId === c.deployment.id;

/** The mark that no listed deployment carries. */
function markText(read: RecordCandidates | CandidatesUnavailable): string[] {
  const { mark } = read;
  if (mark === null) return [];
  const on = markedOn(mark);
  if (mark.verdict === "none") return [`_You marked none of these as the cause ${on}._`, ""];
  const id = `\`${plain(mark.deploymentId)}\``;
  if (read.status === "unavailable") {
    return [`_You marked a deployment as the cause ${on}: ${id}._`, ""];
  }
  return read.list.items.some((c) => isMarked(read, c))
    ? []
    : [`_You marked a deployment that is not in this list as the cause ${on}: ${id}._`, ""];
}

function entry(read: RecordCandidates, c: ChangeCandidate): string[] {
  const d = c.deployment;
  const commit = d.sha === "" ? "commit not recorded" : `commit \`${plain(d.sha.slice(0, 12))}\``;
  const other = c.group === "dependency";
  const service = other ? ` of ${plain(c.service)}` : "";
  const standing = undoneAfterwards(read, c) ? ": undone afterwards" : ": timing only";
  const mark = isMarked(read, c) ? read.mark : null;
  const below = [
    ...(mark === null ? [] : [`Marked as the cause by you ${markedOn(mark)}`]),
    ...undoneOf(read, c).map((u) => undoneText(u, read.openedAtMs)),
    ...(c.pr === null ? [] : [`Pull request: ${hardenedTitleLink(c.pr.title, c.pr.url)}`]),
    ...ciText(c),
    ...c.reasons.map((r) => `${plain(reasonLine(r))}${sourcesOf(r, c.ci)}`),
  ];
  return [
    `- ${hardenedTitleLink(d.title, d.url)}${service}, ${plain(d.environment)}, ${commit}${other && mark === null ? standing : ""}`,
    ...below.map((l) => `  - ${l}`),
  ];
}

function under(heading: string, read: RecordCandidates, items: readonly ChangeCandidate[]) {
  return items.length === 0
    ? []
    : [`### ${heading}`, "", ...items.flatMap((c) => entry(read, c)), ""];
}

const leftOut = (total: number, shown: number, of: string): string[] =>
  total > shown ? [`${String(total - shown)} more of ${of} are not listed.`, ""] : [];

/** The block without its heading. */
export function candidateLines(read: RecordCandidates | CandidatesUnavailable): string[] {
  if (read.status === "unavailable") {
    return [
      ...markText(read),
      "_The deployments that may matter could not be worked out for this older record: its service could not be read from the settings._",
    ];
  }
  const { items, ownTotal, dependencyTotal } = read.list;
  const own = items.filter((c) => c.group === "own");
  const others = items.filter((c) => c.group === "dependency");
  const unmarked = own.filter((c) => !isMarked(read, c));
  const later = unmarked.filter((c) => undoneAfterwards(read, c));
  const anyUndone = items.some((c) => undoneOf(read, c).length > 0);
  return [
    ...(ownTotal + dependencyTotal === 0
      ? [read.status === "stored" ? NONE_THEN : NONE_NOW, ""]
      : []),
    ...markText(read),
    ...under(
      "Confirmed by you",
      read,
      items.filter((c) => isMarked(read, c)),
    ),
    ...under("More than timing", read, later),
    ...under(
      "Timing only",
      read,
      unmarked.filter((c) => !later.includes(c)),
    ),
    ...leftOut(ownTotal, own.length, "this service"),
    ...under(
      "Services it depends on",
      read,
      others.filter((c) => !isMarked(read, c)),
    ),
    ...leftOut(dependencyTotal, others.length, "the services it depends on"),
    ...(read.status === "stored"
      ? []
      : ["_This list was worked out now, not when the incident opened._", ""]),
    ...read.gaps.flatMap((g) => [`_Note: ${g.detail}_`, ""]),
    `_${ONLY_TIMING}${anyUndone ? " Undoing a deployment is often a precaution." : ""}_`,
  ];
}

export function renderCandidates(read: RecordCandidates | CandidatesUnavailable): string {
  return [CANDIDATES_HEADING, "", ...candidateLines(read)].join("\n");
}
