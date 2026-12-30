/** The pull requests of each project: every open one, those closed since the last reading, and the ones that vanished. */

import { itemPrimaryKey } from "../../index/item-key.ts";
import { unexpectedAnswer } from "../../sync/request-failed.ts";
import { parseJsonObject } from "../../util/json-object.ts";
import { extractRecords } from "../unknown-record.ts";
import { FIRST_SYNC_DAYS } from "./changes.ts";
import type { ProjectState } from "./cursor.ts";
import { beginRound, type Part, readEachProject } from "./each-project.ts";
import { giveUpPlace, type PrPlaceMark, type PrStep } from "./pr-cursor.ts";
import {
  isUnchanged,
  type ListedPr,
  listedPr,
  openNumbers,
  pullRequestExternalId,
  upsertPullRequest,
} from "./pull-request-row.ts";
import { isHttpFailure } from "./request.ts";
import { storeReviews } from "./reviews.ts";
import type { AdoRun } from "./run.ts";

const SERVICE_ID = "azure_devops";
const WHAT = "Azure DevOps pull requests";
const WHAT_ONE = "Azure DevOps pull request";
const HOUR_MS = 60 * 60_000;
const PER_PAGE = 100;
const PAGES_PER_RUN = 25;
const SINGLE_READS_PER_RUN = 200;
const MISSING_PER_PROJECT = 20;
export const MAX_OPEN = 1000;

type Raw = Record<string, unknown>;
type ProjectRead = { readonly project: ProjectState; readonly place: PrPlaceMark };

const drop = (numbers: readonly number[], id: number): number[] => numbers.filter((n) => n !== id);

function beginPlace(run: AdoRun, { id, prs }: ProjectState): PrPlaceMark {
  const floor = run.state.prs.floor ?? run.now() - FIRST_SYNC_DAYS * 24 * HOUR_MS;
  const capped = run.state.prs.openFull;
  // Never read by this cursor, which may have followed a lost one: the index still knows the open ones.
  const stored = prs.readAt === undefined ? openNumbers(run.ctx, id) : [];
  return {
    step: capped ? "completed" : "active",
    skip: 0,
    from: prs.readAt === undefined ? floor : prs.readAt - HOUR_MS,
    to: capped ? run.now() : undefined,
    seenOpen: [],
    missing: [...new Set([...prs.open, ...stored])],
  };
}

async function readList(run: AdoRun, { project, place }: ProjectRead): Promise<Raw[]> {
  const span: Record<string, string> =
    place.step === "active"
      ? {}
      : {
          "searchCriteria.queryTimeRangeType": "closed",
          "searchCriteria.minTime": new Date(place.from).toISOString(),
          "searchCriteria.maxTime": new Date(place.to ?? run.now()).toISOString(),
        };
  const { data } = await run.ask(WHAT, {
    path: [project.id, "_apis", "git", "pullrequests"],
    query: {
      "searchCriteria.status": place.step,
      ...span,
      $top: String(PER_PAGE),
      $skip: String(place.skip),
    },
  });
  if (!Array.isArray(data["value"])) throw unexpectedAnswer(WHAT);
  run.readsCode = true;
  run.state.prs.refused = false;
  return extractRecords(data, "value");
}

/** One pull request alone, or null when there is none of this number. */
async function readOne(run: AdoRun, path: readonly string[], id: number): Promise<Raw | null> {
  // One at least, or a list that always asks for a pause would never let a run get further.
  if (run.prReads > 0) run.rest();
  run.prReads += 1;
  try {
    const { data } = await run.ask(WHAT_ONE, {
      path: [...path, "pullrequests", String(id)],
      query: { includeWorkItemRefs: "true" },
    });
    return data;
  } catch (err) {
    if (isHttpFailure(err, WHAT_ONE, 404)) return null;
    throw err;
  }
}

/** Stores what an entry says: "stop" when this run may not ask for another single one, "gone" when it is not there. */
async function storeEntry(
  run: AdoRun,
  raw: Raw,
  listed: ListedPr,
): Promise<"stored" | "stop" | "gone"> {
  const { ctx, org } = run;
  const at = { org, now: run.now() };
  if (!isUnchanged(listed, ctx.itemMetadata(itemPrimaryKey(SERVICE_ID, listed.externalId)))) {
    if (run.prReads >= SINGLE_READS_PER_RUN) return "stop";
    const repository = [listed.projectId, "_apis", "git", "repositories", listed.repositoryId];
    const detail = await readOne(run, repository, listed.id);
    if (detail === null) return "gone";
    upsertPullRequest(ctx, detail, listed, at);
    run.upserted += 1;
  }
  storeReviews(ctx, raw, listed, at.now);
  return "stored";
}

function noteOpen(run: AdoRun, place: PrPlaceMark, id: number): void {
  place.missing = drop(place.missing, id);
  if (place.seenOpen.includes(id)) return;
  place.seenOpen.push(id);
  run.state.prs.openCount += 1;
}

/** Gone since the list was made. One the index has is asked for once more, and then removed. */
function noteGone(run: AdoRun, place: PrPlaceMark, { id, externalId }: ListedPr): void {
  place.seenOpen = drop(place.seenOpen, id);
  if (run.ctx.itemMetadata(itemPrimaryKey(SERVICE_ID, externalId)) === null) return;
  place.missing = [...drop(place.missing, id), id];
}

function noteClosed(place: PrPlaceMark, id: number): void {
  place.missing = drop(place.missing, id);
  place.seenOpen = drop(place.seenOpen, id);
}

/** Whether this open one is one too many. */
function isBeyondLimit(run: AdoRun, place: PrPlaceMark, id: number): boolean {
  return run.state.prs.openCount >= MAX_OPEN && !place.seenOpen.includes(id);
}

/** Stores a page; "stop" when it has to be read again in the next run, "full" at the limit of open ones. */
async function storePage(
  run: AdoRun,
  place: PrPlaceMark,
  rows: readonly Raw[],
): Promise<"stored" | "stop" | "full"> {
  for (const raw of rows) {
    const listed = listedPr(raw, { org: run.org, now: run.now() });
    if (listed === null) continue;
    if (place.step === "active" && isBeyondLimit(run, place, listed.id)) return "full";
    const stored = await storeEntry(run, raw, listed);
    if (stored === "stop") return "stop";
    if (stored === "gone") noteGone(run, place, listed);
    else if (place.step === "active") noteOpen(run, place, listed.id);
    else noteClosed(place, listed.id);
  }
  return "stored";
}

/** Reads the step's list to its end; false when the run's share is used up before that. */
async function readLists(run: AdoRun, read: ProjectRead): Promise<boolean> {
  const { place } = read;
  for (;;) {
    run.rest();
    if (run.prPages >= PAGES_PER_RUN) return false;
    const rows = await readList(run, read);
    run.prPages += 1;
    const stored = await storePage(run, place, rows);
    if (stored === "stop") return false;
    if (stored === "full") {
      run.state.prs.openFull = true;
      run.state.prs.openCapped = true;
      return true;
    }
    if (rows.length < PER_PAGE) return true;
    place.skip += PER_PAGE;
  }
}

/** Removes one that Azure DevOps no longer has, with its votes. */
function forget(run: AdoRun, project: ProjectState, id: number): void {
  const externalId = pullRequestExternalId(id);
  const before = parseJsonObject(run.ctx.itemMetadata(itemPrimaryKey(SERVICE_ID, externalId)));
  if (before?.["ado_project_id"] !== project.id) return;
  run.ctx.deleteItem(SERVICE_ID, externalId);
  run.deleted += 1;
}

/** Asks for one that no list named: gone with its repository, or its state changed in a way the lists do not show. */
async function askMissing(run: AdoRun, read: ProjectRead, id: number): Promise<boolean> {
  const { project, place } = read;
  const raw = await readOne(run, [project.id, "_apis", "git"], id);
  const listed = raw === null ? null : listedPr(raw, { org: run.org, now: run.now() });
  if (raw === null) forget(run, project, id);
  else if (listed !== null) {
    if ((await storeEntry(run, raw, listed)) === "stop") return false;
    if (listed.isOpen) noteOpen(run, place, id);
  }
  place.missing = drop(place.missing, id);
  return true;
}

/** At the limit of open ones most of the known ones were not looked for, so none of them counts as missing. */
async function readMissing(run: AdoRun, read: ProjectRead): Promise<boolean> {
  if (run.state.prs.openFull) return true;
  for (const id of read.place.missing.slice(0, MISSING_PER_PROJECT)) {
    if (run.prReads >= SINGLE_READS_PER_RUN) return false;
    if (!(await askMissing(run, read, id))) return false;
  }
  return true;
}

const NEXT: Readonly<Record<PrStep, PrStep | null>> = {
  active: "completed",
  completed: "abandoned",
  abandoned: "missing",
  missing: null,
};

/** Reads one project to its end; false when the run's share is used up before that. */
async function readProject(run: AdoRun, project: ProjectState): Promise<boolean> {
  const { prs } = project;
  prs.place ??= beginPlace(run, project);
  const { place } = prs;
  for (let step: PrStep | null = place.step; step !== null; step = NEXT[step]) {
    if (step !== place.step) {
      place.step = step;
      place.skip = 0;
    }
    const read = step === "missing" ? readMissing : readLists;
    if (!(await read(run, { project, place }))) return false;
    // Only now: whatever is closed while the open ones are read is still found among the closed ones.
    if (step === "active") place.to = run.now();
  }
  prs.readAt = place.to;
  prs.open = [...place.seenOpen, ...place.missing];
  prs.place = undefined;
  return true;
}

const PULL_REQUESTS: Part = {
  what: WHAT,
  things: "pull requests",
  of: (project) => project.prs,
  read: readProject,
  giveUp: (project) => giveUpPlace(project.prs),
  answered: (run) => run.readsCode,
};

/** Goes on with the round: each project once. False when the run's share is used up before all were read. */
export async function readPullRequests(run: AdoRun): Promise<boolean> {
  const { prs, projects } = run.state;
  if (beginRound(run, PULL_REQUESTS)) {
    prs.openCount = 0;
    prs.openFull = false;
  }
  const round = await readEachProject(run, PULL_REQUESTS);
  if (round === "refused") prs.refused = true;
  if (round === "finished") {
    prs.openCapped = prs.openFull;
    if (projects.every((p) => p.prs.readAt !== undefined)) prs.floor = null;
  }
  return round !== "unfinished";
}
