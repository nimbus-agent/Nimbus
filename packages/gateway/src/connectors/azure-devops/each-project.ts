/** One round over the projects for a part that needs a right of its own: pull requests (code) and builds. */

import { mayNotRead, roundFailed } from "../../sync/request-failed.ts";
import { SyncRequestFailedError, UnauthenticatedError } from "../../sync/types.ts";
import { FAILURES_IN_A_ROW } from "./changes.ts";
import { encodeCursor, type ProjectState } from "./cursor.ts";
import type { PartOfProject } from "./part-report.ts";
import { AdoNotAllowed } from "./request.ts";
import type { AdoRun } from "./run.ts";

/** The token's rights do not cover this part; everything else about it is good. */
class PartRefused extends Error {}

export type Part = {
  /** Names the requests in a failure's message. */
  readonly what: string;
  /** What the token may then not read. */
  readonly things: string;
  readonly of: (project: ProjectState) => PartOfProject;
  /** Reads one project to its end; false when the run's share is used up before that. */
  readonly read: (run: AdoRun, project: ProjectState) => Promise<boolean>;
  /** Drops the place in a project, so that the next reading begins at the start. */
  readonly giveUp: (project: ProjectState) => void;
  /** Azure DevOps has answered a question about this part in this run. */
  readonly answered: (run: AdoRun) => boolean;
};

/**
 * Azure DevOps answers a token without the right as it answers a dead one. So before the part's first answer a
 * question that such a token may ask decides which of the two it is.
 */
async function tellRefusal(
  run: AdoRun,
  part: Part,
  project: ProjectState,
  err: unknown,
): Promise<unknown> {
  if (!(err instanceof UnauthenticatedError) || part.answered(run)) return err;
  try {
    await run.ask("Azure DevOps project", { path: ["_apis", "projects", project.id] });
  } catch (cause) {
    return cause;
  }
  return new PartRefused();
}

/** What went wrong with this project: `null` when it was read, or when it may not be. */
async function tryProject(
  run: AdoRun,
  part: Part,
  project: ProjectState,
): Promise<SyncRequestFailedError | null | "unfinished"> {
  const kept = part.of(project);
  try {
    if (!(await part.read(run, project))) return "unfinished";
    kept.trouble = undefined;
    return null;
  } catch (error_) {
    const err = await tellRefusal(run, part, project, error_);
    if (err instanceof AdoNotAllowed) kept.trouble = "not_allowed";
    else if (err instanceof SyncRequestFailedError) kept.trouble = "failed";
    else throw err;
    part.giveUp(project);
    return err instanceof SyncRequestFailedError ? err : null;
  }
}

/** Begins a new round when the last one is over, or on a sync by hand; true when it did. */
export function beginRound({ state, ctx }: AdoRun, part: Part): boolean {
  const { projects } = state;
  if (ctx.forced !== true && !projects.every((p) => part.of(p).done)) return false;
  for (const project of projects) {
    part.giveUp(project);
    part.of(project).done = false;
  }
  return true;
}

function failRound(run: AdoRun, part: Part, failure: SyncRequestFailedError | null): never {
  const { message } = failure ?? mayNotRead(part.what, part.things);
  throw roundFailed(message, encodeCursor(run.state));
}

async function eachProject(run: AdoRun, part: Part): Promise<boolean> {
  const { projects } = run.state;
  let inARow = 0;
  let first: SyncRequestFailedError | null = null;
  for (const project of projects.filter((p) => !part.of(p).done)) {
    const read = await tryProject(run, part, project);
    if (read === "unfinished") return false;
    inARow = read === null ? 0 : inARow + 1;
    first ??= read;
    part.of(project).done = true;
    if (inARow === FAILURES_IN_A_ROW) failRound(run, part, first);
  }
  const troubles = projects.map((p) => part.of(p).trouble);
  if (troubles.every((trouble) => trouble === "not_allowed")) throw new PartRefused();
  if (troubles.every((trouble) => trouble !== undefined)) failRound(run, part, first);
  return true;
}

/** Goes on with the round: each project once. A part that is refused is over; the next run tries it again. */
export async function readEachProject(
  run: AdoRun,
  part: Part,
): Promise<"finished" | "unfinished" | "refused"> {
  try {
    return (await eachProject(run, part)) ? "finished" : "unfinished";
  } catch (err) {
    if (!(err instanceof PartRefused)) throw err;
    for (const project of run.state.projects) {
      part.giveUp(project);
      part.of(project).done = true;
    }
    return "refused";
  }
}
