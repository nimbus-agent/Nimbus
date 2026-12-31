/** The change stream of each project: every ticket made, changed or deleted since the place kept in the cursor. */

import { itemPrimaryKey } from "../../index/item-store.ts";
import { mayNotRead, roundFailed, unexpectedAnswer } from "../../sync/request-failed.ts";
import { SyncRequestFailedError } from "../../sync/types.ts";
import { parseJsonObject } from "../../util/json-object.ts";
import { asRecord, extractRecords, numberField, stringField } from "../unknown-record.ts";
import { encodeCursor, type ProjectState } from "./cursor.ts";
import { type AdoProject, type TicketPlace, upsertTicket } from "./item-row.ts";
import { AdoNotAllowed, isHttpFailure } from "./request.ts";
import type { AdoRun } from "./run.ts";

const SERVICE_ID = "azure_devops";
const WHAT = "Azure DevOps ticket changes";
const PARENTS = "Azure DevOps parents of tickets";
const PER_PAGE = 200;
const PAGES_PER_RUN = 25;
export const FIRST_SYNC_DAYS = 30;
/** So many projects in a row that could not be read: Azure DevOps is down, and the others wait. */
export const FAILURES_IN_A_ROW = 3;

type Page = { readonly rows: Record<string, unknown>[]; readonly last: boolean };

/** Where a stream without a place begins. */
function startOf(run: AdoRun, project: ProjectState): string {
  const floor = run.state.floor ?? run.now() - FIRST_SYNC_DAYS * 86_400_000;
  return new Date(Math.min(floor, project.readAt ?? floor)).toISOString();
}

async function readPage(run: AdoRun, project: ProjectState): Promise<Page & { token: string }> {
  const { data } = await run.ask(WHAT, {
    path: [project.id, "_apis", "wit", "reporting", "workitemrevisions"],
    query: {
      ...(project.token === undefined
        ? { startDateTime: startOf(run, project) }
        : { continuationToken: project.token }),
      includeLatestOnly: "true",
      includeDeleted: "true",
      includeIdentityRef: "true",
      $expand: "fields",
      $maxPageSize: String(PER_PAGE),
    },
  });
  const token = stringField(data, "continuationToken") ?? "";
  const last = data["isLastBatch"];
  if (!Array.isArray(data["values"]) || token === "" || typeof last !== "boolean") {
    throw unexpectedAnswer(WHAT);
  }
  // Not at the end, and no further than before: the next question would get the same answer.
  if (!last && token === project.token) throw unexpectedAnswer(WHAT);
  return { rows: extractRecords(data, "values"), last, token };
}

/** Removes a ticket this project no longer has. One that another project has by now stays. */
function forget(run: AdoRun, ticket: Record<string, unknown>, project: AdoProject): void {
  const externalId = String(numberField(ticket, "id") ?? "");
  const stored = run.ctx.itemMetadata(itemPrimaryKey(SERVICE_ID, externalId));
  if (stored === null) return;
  const metadata = parseJsonObject(stored) ?? {};
  if (metadata["ado_project_id"] !== project.id) return;
  run.ctx.deleteItem(SERVICE_ID, externalId);
  run.deleted += 1;
}

function projectNameOf(ticket: Record<string, unknown>): string | undefined {
  return stringField(asRecord(ticket["fields"]) ?? {}, "System.TeamProject");
}

/** Whether the ticket says it is in another project than the one that was asked. */
export function isElsewhere(ticket: Record<string, unknown>, project: AdoProject): boolean {
  const name = projectNameOf(ticket);
  return name !== undefined && name !== project.name;
}

/** The project's name now: tickets of a project that was renamed today would look like someone else's. */
async function refreshName(run: AdoRun, project: ProjectState): Promise<void> {
  const what = "Azure DevOps project";
  const { data } = await run.ask(what, { path: ["_apis", "projects", project.id] });
  const name = stringField(data, "name") ?? "";
  if (name === "") throw unexpectedAnswer(what);
  project.name = name;
}

function isGone(ticket: Record<string, unknown>, project: AdoProject): boolean {
  const deleted =
    ticket["isDeleted"] === true || asRecord(ticket["fields"])?.["System.IsDeleted"] === true;
  return deleted || isElsewhere(ticket, project);
}

/** The stream leaves a ticket's parent out, however it is asked (seen at Microsoft's own service). */
async function withParents(
  run: AdoRun,
  project: AdoProject,
  rows: Record<string, unknown>[],
): Promise<Record<string, unknown>[]> {
  const ids = rows.flatMap((row) => (isGone(row, project) ? [] : (numberField(row, "id") ?? [])));
  if (ids.length === 0) return rows;
  const { data } = await run.ask(PARENTS, {
    path: [project.id, "_apis", "wit", "workitemsbatch"],
    body: { ids, fields: ["System.Parent"], errorPolicy: "omit" },
  });
  if (!Array.isArray(data["value"])) throw unexpectedAnswer(PARENTS);
  const parents = new Map(
    extractRecords(data, "value").map((row) => [
      row["id"],
      asRecord(row["fields"])?.["System.Parent"],
    ]),
  );
  return rows.map((row) => ({
    ...row,
    fields: { ...asRecord(row["fields"]), "System.Parent": parents.get(row["id"]) },
  }));
}

function storeRow(run: AdoRun, ticket: Record<string, unknown>, place: TicketPlace): void {
  const { project } = place;
  if (isGone(ticket, project)) forget(run, ticket, project);
  else if (upsertTicket(run.ctx, ticket, place) !== null) run.upserted += 1;
}

/** Reads one project to its end; false when the run's share of pages is used up before that. */
async function readProject(run: AdoRun, project: ProjectState): Promise<boolean> {
  for (;;) {
    run.rest();
    if (run.pages >= PAGES_PER_RUN) return false;
    const place = await run.placeOf(project);
    run.rest();
    const { rows, last, token } = await readPage(run, project);
    run.pages += 1;
    if (rows.some((row) => isElsewhere(row, project))) await refreshName(run, project);
    for (const row of await withParents(run, project, rows)) storeRow(run, row, place);
    project.token = token;
    if (!last) continue;
    project.readAt = run.now();
    return true;
  }
}

/** Azure DevOps refuses a place it no longer knows with a 400; the stream then begins anew. */
function placeRefused(err: SyncRequestFailedError, project: ProjectState): boolean {
  return project.token !== undefined && isHttpFailure(err, WHAT, 400);
}

/** Notes why this project gave nothing. An error that is not about this one project goes on. */
function noteTrouble(err: unknown, project: ProjectState): SyncRequestFailedError | null {
  if (err instanceof AdoNotAllowed) {
    project.trouble = "not_allowed";
    return null;
  }
  if (!(err instanceof SyncRequestFailedError)) throw err;
  project.trouble = "failed";
  if (placeRefused(err, project)) project.token = undefined;
  return err;
}

/** What went wrong with this project: `null` when it was read, or when it may not be. */
async function tryProject(
  run: AdoRun,
  project: ProjectState,
): Promise<SyncRequestFailedError | null | "unfinished"> {
  try {
    if (!(await readProject(run, project))) return "unfinished";
    project.trouble = undefined;
    return null;
  } catch (err) {
    return noteTrouble(err, project);
  }
}

function failRound(run: AdoRun, failure: SyncRequestFailedError | null): never {
  const { message } = failure ?? mayNotRead(WHAT, "tickets");
  throw roundFailed(message, encodeCursor(run.state));
}

/**
 * Goes on with the round: each project once. False when the run's share of pages is used up before all were read.
 * One project that cannot be read is noted in the cursor; a round in which none could be read has failed.
 */
export async function readChanges(run: AdoRun): Promise<boolean> {
  const { projects } = run.state;
  if (projects.every((p) => p.done)) for (const p of projects) p.done = false;
  let inARow = 0;
  let first: SyncRequestFailedError | null = null;
  for (const project of projects.filter((p) => !p.done)) {
    const read = await tryProject(run, project);
    if (read === "unfinished") return false;
    inARow = read === null ? 0 : inARow + 1;
    first ??= read;
    project.done = true;
    if (inARow === FAILURES_IN_A_ROW) failRound(run, first);
  }
  if (projects.every((p) => p.trouble !== undefined)) failRound(run, first);
  run.state.floor = null;
  return true;
}
