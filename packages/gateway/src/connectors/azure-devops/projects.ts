/** Which projects are read: the ones the token can see, narrowed to those in `[azure_devops]`. */

import { roundFailed, unexpectedAnswer } from "../../sync/request-failed.ts";
import { codeUnitCompare } from "../../util/code-unit-compare.ts";
import { extractRecords, stringField } from "../unknown-record.ts";
import { freshProjectBuilds } from "./build-cursor.ts";
import { encodeCursor } from "./cursor.ts";
import type { AdoProject } from "./item-row.ts";
import { freshProjectPrs } from "./pr-cursor.ts";
import type { AdoAsk } from "./request.ts";
import type { AdoRun } from "./run.ts";

const WHAT = "Azure DevOps projects";
const PROJECTS_MAX_AGE_MS = 24 * 60 * 60_000;
const PER_PAGE = 200;
const MAX_PAGES = 100;

const lower = (name: string): string => name.toLowerCase();

function projectOf(row: Record<string, unknown>): AdoProject {
  const id = stringField(row, "id") ?? "";
  const name = stringField(row, "name") ?? "";
  if (id === "" || name === "") throw unexpectedAnswer(WHAT);
  return { id, name };
}

/** One page, and the mark of the next one; an empty mark: there is none. */
async function readPage(
  ask: AdoAsk,
  mark: string,
): Promise<{ readonly projects: AdoProject[]; readonly next: string }> {
  const { data, continuationToken } = await ask(WHAT, {
    path: ["_apis", "projects"],
    query: { $top: String(PER_PAGE), ...(mark === "" ? {} : { continuationToken: mark }) },
  });
  if (!Array.isArray(data["value"])) throw unexpectedAnswer(WHAT);
  return {
    projects: extractRecords(data, "value").map(projectOf),
    next: continuationToken ?? "",
  };
}

/** The whole list, or an error: a part of it would look as if the other projects were gone. */
async function listProjects(ask: AdoAsk): Promise<AdoProject[]> {
  const found: AdoProject[] = [];
  let mark = "";
  for (let page = 0; page < MAX_PAGES; page++) {
    const { projects, next } = await readPage(ask, mark);
    found.push(...projects);
    if (next === "") return found;
    if (next === mark) throw unexpectedAnswer(WHAT);
    mark = next;
  }
  throw unexpectedAnswer(WHAT);
}

function sameNames(a: readonly string[] | null, b: readonly string[] | null): boolean {
  const key = (names: readonly string[] | null): string =>
    JSON.stringify(names?.map(lower).sort(codeUnitCompare) ?? null);
  return key(a) === key(b);
}

/** Reads the list when it is due, and removes the rows of projects that are no longer in it. */
export async function refreshProjects(
  run: AdoRun,
  wanted: readonly string[] | null,
): Promise<void> {
  const { state, ctx } = run;
  const due =
    ctx.forced === true ||
    run.now() - state.projectsAt > PROJECTS_MAX_AGE_MS ||
    !sameNames(state.wanted, wanted) ||
    // The list may have been corrected, or the project made, since a name was not found.
    state.missing.length > 0;
  if (!due) return;

  const all = await listProjects(run.ask);
  if (all.length === 0) {
    throw roundFailed(`${WHAT}: the token can see no project`, encodeCursor(state));
  }
  const names = new Set(all.map((p) => lower(p.name)));
  state.missing = wanted?.filter((name) => !names.has(lower(name))) ?? [];
  const listed = wanted === null ? null : new Set(wanted.map(lower));
  const chosen = all.filter((p) => listed === null || listed.has(lower(p.name)));
  if (chosen.length === 0) {
    throw roundFailed(
      `${WHAT}: none of the projects listed in [azure_devops] was found`,
      encodeCursor(state),
    );
  }
  const before = new Map(state.projects.map((p) => [p.id, p]));
  // Between two rounds a new project joins the next one. Not done, it would look like the rest of a round, and the
  // others would wait.
  const done = state.projects.every((p) => p.done);
  const prsDone = state.projects.every((p) => p.prs.done);
  const buildsDone = state.projects.every((p) => p.builds.done);
  state.projects = chosen.map(({ id, name }) => ({
    ...(before.get(id) ?? {
      id,
      done,
      prs: { ...freshProjectPrs(), done: prsDone },
      builds: { ...freshProjectBuilds(), done: buildsDone },
    }),
    name,
  }));
  state.wanted = wanted;
  state.projectsAt = run.now();
  // Votes before their pull requests, so that each row is counted once.
  for (const type of ["issue", "reviewer_state", "pr", "ci_run"]) {
    run.deleted += ctx.replaceItemSet(type, [], {
      metadataNotIn: {
        key: "ado_project_id",
        values: chosen.map((p) => p.id),
        presentOnly: true,
      },
    });
  }
}
