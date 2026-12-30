/** Which projects are read: the ones the token can see, narrowed to those in `[azure_devops]`. */

import { roundFailed, unexpectedAnswer } from "../../sync/request-failed.ts";
import { codeUnitCompare } from "../../util/code-unit-compare.ts";
import { extractRecords, stringField } from "../unknown-record.ts";
import { encodeCursor } from "./cursor.ts";
import type { AdoProject } from "./item-row.ts";
import type { AdoAsk } from "./request.ts";
import type { AdoRun } from "./run.ts";

const WHAT = "Azure DevOps projects";
const PROJECTS_MAX_AGE_MS = 24 * 60 * 60_000;
const PER_PAGE = 200;
const MAX_PAGES = 100;

const lower = (name: string): string => name.toLowerCase();

/** The whole list, or an error: a part of it would look as if the other projects were gone. */
async function listProjects(ask: AdoAsk): Promise<AdoProject[]> {
  const found: AdoProject[] = [];
  let mark: string | null = null;
  for (let page = 0; page < MAX_PAGES; page++) {
    const { data, continuationToken } = await ask(WHAT, {
      path: ["_apis", "projects"],
      query: {
        $top: String(PER_PAGE),
        ...(mark === null ? {} : { continuationToken: mark }),
      },
    });
    if (!Array.isArray(data["value"])) throw unexpectedAnswer(WHAT);
    for (const row of extractRecords(data, "value")) {
      const id = stringField(row, "id") ?? "";
      const name = stringField(row, "name") ?? "";
      if (id === "" || name === "") throw unexpectedAnswer(WHAT);
      found.push({ id, name });
    }
    if (continuationToken === null || continuationToken === "") return found;
    if (continuationToken === mark) throw unexpectedAnswer(WHAT);
    mark = continuationToken;
  }
  throw unexpectedAnswer(WHAT);
}

function sameNames(a: readonly string[] | null, b: readonly string[] | null): boolean {
  const key = (names: readonly string[] | null): string =>
    JSON.stringify(names?.map(lower).sort(codeUnitCompare) ?? null);
  return key(a) === key(b);
}

/** Reads the list when it is due, and removes the tickets of projects that are no longer in it. */
export async function refreshProjects(
  run: AdoRun,
  wanted: readonly string[] | null,
): Promise<void> {
  const { state, ctx } = run;
  const due =
    ctx.forced === true ||
    run.now() - state.projectsAt > PROJECTS_MAX_AGE_MS ||
    !sameNames(state.wanted, wanted);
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
  state.projects = chosen.map(({ id, name }) => ({
    ...(before.get(id) ?? { id, done: false }),
    name,
  }));
  state.wanted = wanted;
  state.projectsAt = run.now();
  run.deleted += ctx.replaceItemSet("issue", [], {
    metadataNotIn: {
      key: "ado_project_id",
      values: chosen.map((p) => p.id),
      presentOnly: true,
    },
  });
}
