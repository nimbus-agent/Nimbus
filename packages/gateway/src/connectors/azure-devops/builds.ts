/** The builds of each project: those that finished since the last reading, the running ones, and what became of others. */

import { itemPrimaryKey } from "../../index/item-key.ts";
import { unexpectedAnswer } from "../../sync/request-failed.ts";
import { extractRecords } from "../unknown-record.ts";
import type { BuildPlaceMark, BuildStep } from "./build-cursor.ts";
import {
  buildExternalId,
  isSameBuild,
  listedBuild,
  unfinishedNumbers,
  upsertBuild,
} from "./build-row.ts";
import type { ProjectState } from "./cursor.ts";
import { beginRound, type Part, readEachProject } from "./each-project.ts";
import type { AdoRun } from "./run.ts";

const SERVICE_ID = "azure_devops";
const WHAT = "Azure DevOps builds";
const MINUTE_MS = 60_000;
export const FIRST_BUILD_DAYS = 7;
const OVERLAP_MS = 10 * MINUTE_MS;
const PER_PAGE = 200;
/** Questions for finished builds. A project without a new one costs one, so there are more than the builds need. */
const PAGES_PER_RUN = 25;
const BUILDS_PER_RUN = 1000;
export const MAX_RUNNING = 100;
const NUMBERS_PER_QUESTION = 100;
const QUESTIONS_PER_ROUND = 3;

type Raw = Record<string, unknown>;
type ProjectRead = { readonly project: ProjectState; readonly place: BuildPlaceMark };
type Listed = { readonly rows: Raw[]; readonly next: string };

function beginPlace(run: AdoRun, { builds }: ProjectState): BuildPlaceMark {
  const floor = run.state.builds.floor ?? run.now() - FIRST_BUILD_DAYS * 24 * 60 * MINUTE_MS;
  const from = builds.readAt === undefined ? floor : builds.readAt - OVERLAP_MS;
  return { step: "finished", from, seen: [], questions: 0 };
}

async function askFor(
  run: AdoRun,
  project: ProjectState,
  query: Readonly<Record<string, string>>,
): Promise<Listed> {
  run.rest();
  const { data, continuationToken } = await run.ask(WHAT, {
    path: [project.id, "_apis", "build", "builds"],
    query,
  });
  if (!Array.isArray(data["value"])) throw unexpectedAnswer(WHAT);
  run.readsBuilds = true;
  run.state.builds.refused = false;
  return { rows: extractRecords(data, "value"), next: continuationToken ?? "" };
}

/** Stores what is new in the entries, and says which builds they are and when the last of them finished. */
function store(run: AdoRun, project: ProjectState, rows: readonly Raw[]) {
  const at = { org: run.org, project, projects: run.state.projects };
  const ids: number[] = [];
  let latest: number | undefined;
  for (const raw of rows) {
    const listed = listedBuild(raw, at);
    if (listed === null) continue;
    ids.push(listed.id);
    if (listed.finishedMs !== null) latest = Math.max(latest ?? 0, listed.finishedMs);
    if (isSameBuild(listed, run.ctx.itemMetadata(itemPrimaryKey(SERVICE_ID, listed.externalId)))) {
      continue;
    }
    upsertBuild(run.ctx, listed, run.now());
    run.upserted += 1;
  }
  return { ids, latest };
}

/** A page's mark is the finish time of the first build behind it. One that Azure DevOps does not follow repeats itself. */
async function readFinished(run: AdoRun, { project, place }: ProjectRead): Promise<boolean> {
  for (;;) {
    const isFull = run.buildsRead + PER_PAGE > BUILDS_PER_RUN;
    if (isFull || run.buildPages >= PAGES_PER_RUN) return false;
    const { rows, next } = await askFor(run, project, {
      statusFilter: "completed",
      queryOrder: "finishTimeAscending",
      minTime: new Date(place.from).toISOString(),
      $top: String(PER_PAGE),
      ...(place.token === undefined ? {} : { continuationToken: place.token }),
    });
    if (next !== "" && next === place.token) throw unexpectedAnswer(WHAT);
    run.buildPages += 1;
    run.buildsRead += rows.length;
    const { latest } = store(run, project, rows);
    if (latest !== undefined) place.latest = Math.max(latest, place.latest ?? 0);
    if (next === "") return true;
    place.token = next;
  }
}

async function readRunning(run: AdoRun, { project, place }: ProjectRead): Promise<boolean> {
  const { rows, next } = await askFor(run, project, {
    statusFilter: "inProgress,notStarted,cancelling,postponed",
    queryOrder: "queueTimeDescending",
    $top: String(MAX_RUNNING),
  });
  place.seen = store(run, project, rows).ids;
  if (next !== "") {
    run.state.builds.runningFull = true;
    run.state.builds.runningCapped = true;
  }
  return true;
}

/** Those the index still holds as unfinished: they ended before the time that is read twice, or are gone. */
async function readUnfinished(run: AdoRun, { project, place }: ProjectRead): Promise<boolean> {
  while (place.questions < QUESTIONS_PER_ROUND) {
    const left = unfinishedNumbers(run.ctx, project.id).filter((id) => !place.seen.includes(id));
    const numbers = left.sort((a, b) => a - b).slice(0, NUMBERS_PER_QUESTION);
    if (numbers.length === 0) return true;
    const { rows, next } = await askFor(run, project, {
      buildIds: numbers.join(","),
      $top: String(NUMBERS_PER_QUESTION),
    });
    place.questions += 1;
    place.seen.push(...numbers);
    const { ids } = store(run, project, rows);
    // With more to come, a number that was not answered may still be there.
    if (next !== "") continue;
    for (const id of numbers.filter((n) => !ids.includes(n))) {
      run.ctx.deleteItem(SERVICE_ID, buildExternalId(project.id, id));
      run.deleted += 1;
    }
  }
  return true;
}

const STEPS: readonly {
  readonly step: BuildStep;
  readonly read: (run: AdoRun, read: ProjectRead) => Promise<boolean>;
}[] = [
  { step: "finished", read: readFinished },
  { step: "running", read: readRunning },
  { step: "unfinished", read: readUnfinished },
];

async function readProject(run: AdoRun, project: ProjectState): Promise<boolean> {
  const { builds } = project;
  builds.place ??= beginPlace(run, project);
  const { place } = builds;
  for (const { step, read } of STEPS.slice(STEPS.findIndex((s) => s.step === place.step))) {
    place.step = step;
    if (!(await read(run, { project, place }))) return false;
  }
  builds.readAt = Math.max(place.latest ?? place.from, builds.readAt ?? 0);
  builds.place = undefined;
  return true;
}

const BUILDS: Part = {
  what: WHAT,
  things: "builds",
  of: (project) => project.builds,
  read: readProject,
  giveUp: (project) => {
    project.builds.place = undefined;
  },
  answered: (run) => run.readsBuilds,
};

/** Goes on with the round. False when the run's share is used up before all projects were read. */
export async function readBuilds(run: AdoRun): Promise<boolean> {
  const { builds, projects } = run.state;
  if (beginRound(run, BUILDS)) builds.runningFull = false;
  const round = await readEachProject(run, BUILDS);
  if (round === "refused") builds.refused = true;
  if (round === "finished") {
    builds.runningCapped = builds.runningFull;
    if (projects.every((p) => p.builds.readAt !== undefined)) builds.floor = null;
  }
  return round !== "unfinished";
}
