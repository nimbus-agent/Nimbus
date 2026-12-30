/** "What is assigned to me", asked of each project once a day: it finds the old tickets no change stream names. */

import { WORK_SNAPSHOT_MAX_IDS } from "../../index/work-snapshot-store.ts";
import { unexpectedAnswer } from "../../sync/request-failed.ts";
import { SyncRequestFailedError } from "../../sync/types.ts";
import { errorText } from "../../util/error-text.ts";
import { extractRecords, numberField } from "../unknown-record.ts";
import { FAILURES_IN_A_ROW, isElsewhere } from "./changes.ts";
import type { MineAsking, ProjectState } from "./cursor.ts";
import { type TicketPlace, upsertTicket } from "./item-row.ts";
import { ADO_ORIGIN } from "./org.ts";
import { AdoNotAllowed } from "./request.ts";
import type { AdoRun } from "./run.ts";

const WHAT = "Azure DevOps tickets assigned to you";
const HOUR_MS = 60 * 60_000;
/** Also what one request for tickets takes. */
export const MINE_PER_PROJECT = 200;

/** `@Me` is whoever the token belongs to. Without `@project` the answer would be the whole organization's. */
function mineQuery(closedStates: readonly string[]): string {
  const quoted = closedStates.map((state) => `'${state.replaceAll("'", "''")}'`);
  const open = quoted.length === 0 ? "" : ` AND [System.State] NOT IN (${quoted.join(", ")})`;
  return (
    "SELECT [System.Id] FROM WorkItems WHERE [System.TeamProject] = @project " +
    `AND [System.AssignedTo] = @Me${open} ORDER BY [System.ChangedDate] DESC`
  );
}

async function askProject(run: AdoRun, place: TicketPlace, asking: MineAsking): Promise<void> {
  const wit = [place.project.id, "_apis", "wit"];
  const found = await run.ask(WHAT, {
    path: [...wit, "wiql"],
    query: { $top: String(MINE_PER_PROJECT) },
    body: { query: mineQuery(place.types.closedStates) },
  });
  if (!Array.isArray(found.data["workItems"])) throw unexpectedAnswer(WHAT);
  const ids = extractRecords(found.data, "workItems").flatMap(
    (row) => numberField(row, "id") ?? [],
  );
  if (ids.length === 0) return;

  const { data } = await run.ask(WHAT, {
    path: [...wit, "workitemsbatch"],
    body: { ids, $expand: "fields", errorPolicy: "omit" },
  });
  if (!Array.isArray(data["value"])) throw unexpectedAnswer(WHAT);
  for (const ticket of extractRecords(data, "value")) {
    if (isElsewhere(ticket, place.project)) continue;
    const id = upsertTicket(run.ctx, ticket, place);
    if (id === null) continue;
    asking.ids.push(id);
    run.upserted += 1;
  }
  asking.capped ||= ids.length >= MINE_PER_PROJECT;
}

/** What went wrong with this project's question; an error that is not about this one project goes on. */
async function tryProject(
  run: AdoRun,
  project: ProjectState,
  asking: MineAsking,
): Promise<string | null> {
  run.rest();
  try {
    const place = await run.placeOf(project);
    run.rest();
    await askProject(run, place, asking);
  } catch (err) {
    if (err instanceof SyncRequestFailedError || err instanceof AdoNotAllowed) return err.message;
    throw err;
  }
  asking.asked.push(project.id);
  return null;
}

/**
 * The old answer stays until every project has answered, also one whose changes could not be read: without its answer
 * its tickets would drop out of the owner's work. Only a project the token may not read is left out.
 */
async function askEachProject(run: AdoRun): Promise<string | null> {
  const { state } = run;
  state.asking ??= { at: run.now(), ids: [], asked: [], capped: false };
  const { asking } = state;
  let first: string | null = null;
  let inARow = 0;
  for (const project of state.projects) {
    if (project.trouble === "not_allowed" || asking.asked.includes(project.id)) continue;
    const failure = await tryProject(run, project, asking);
    inARow = failure === null ? 0 : inARow + 1;
    first ??= failure;
    if (inARow === FAILURES_IN_A_ROW) break;
  }
  if (first !== null) return first;
  state.mine = { ids: asking.ids, at: asking.at };
  state.mineCapped = asking.capped;
  return null;
}

/** A question that fails is asked again an hour later; the run goes on without it. */
export async function askMine(run: AdoRun): Promise<void> {
  const { state, ctx } = run;
  if (ctx.forced !== true && run.now() < state.mineDueAt) return;
  const failure = await askEachProject(run);
  if (failure !== null) {
    ctx.logger.warn(
      { service: "azure_devops", err: failure },
      "azure devops sync: could not ask every project which tickets are assigned to you",
    );
  }
  state.mineDueAt = run.now() + (failure === null ? 24 : 1) * HOUR_MS;
  state.asking = null;
}

/** "My open work", from the index. A failed write keeps the old list; the sync has succeeded. */
export function replaceMyWork(run: AdoRun, userId: string): void {
  const { ctx, state } = run;
  const answer =
    state.mine === null || state.mineCapped
      ? undefined
      : { externalIds: state.mine.ids, at: state.mine.at };
  try {
    ctx.replaceWorkSnapshot(
      "assigned",
      ctx.assignedOpenItems({
        assigneeId: userId,
        urlPrefix: `${ADO_ORIGIN}/${run.org}/`,
        answer,
        limit: WORK_SNAPSHOT_MAX_IDS,
      }),
    );
  } catch (err) {
    ctx.logger.warn(
      { service: "azure_devops", err: errorText(err) },
      "work snapshot kept: it could not be rebuilt from the index",
    );
  }
}
