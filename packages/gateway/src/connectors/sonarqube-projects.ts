/** The project list, and which projects one run reads. */
import { requestFailed } from "../sync/request-failed.ts";
import type { FetchOutcome } from "./_lib/fetch-outcome.ts";
import { decodeNimbusJsonCursorObject, encodeNimbusJsonCursor } from "./nimbus-json-cursor.ts";
import { MAX_PAGES, PAGE_SIZE, pagingTotal, type Truncation } from "./sonarqube-limits.ts";
import { WalkTally } from "./sonarqube-sweep.ts";
import { asRecord, stringField } from "./unknown-record.ts";

const CURSOR_PREFIX = "nimbus-sonarqube1:";
/** Each project costs two requests of 60 a minute, so a run cannot take them all. */
const PROJECTS_PER_RUN = 100;

export interface ProjectList {
  /** Every key read, once each, in code-unit order. */
  readonly keys: string[];
  /** The listed keys, or null when the list was not complete. */
  readonly listed: string[] | null;
  readonly bytes: number;
}

function extractComponents(parsed: unknown): unknown[] {
  const components = asRecord(parsed)?.["components"];
  return Array.isArray(components) ? components : [];
}

function byCodeUnit(a: string, b: string): number {
  if (a < b) return -1;
  return a > b ? 1 : 0;
}

interface ListWalk extends ProjectList {
  readonly total: number;
  readonly pages: number;
}

/** One page of the project list, or an error that says why it could not be read. */
async function readProjectPage(
  get: (path: string) => Promise<FetchOutcome>,
  organization: string,
  page: number,
) {
  const params = new URLSearchParams({
    qualifiers: "TRK",
    ps: String(PAGE_SIZE),
    p: String(page),
  });
  if (organization !== "") params.set("organization", organization);
  const outcome = await get(`/api/components/search?${params.toString()}`);
  if (outcome.kind !== "ok") throw requestFailed("sonarqube projects", outcome);
  return outcome;
}

async function walkProjects(
  get: (path: string) => Promise<FetchOutcome>,
  organization: string,
): Promise<ListWalk> {
  const tally = new WalkTally("components");
  const keys = new Set<string>();
  let bytes = 0;
  let total = 0;
  let pages = 0;
  while (pages < MAX_PAGES) {
    pages += 1;
    const outcome = await readProjectPage(get, organization, pages);
    bytes += outcome.bytes;
    tally.page(outcome.parsed);
    const components = extractComponents(outcome.parsed);
    for (const c of components) {
      const row = asRecord(c);
      const key = row === undefined ? undefined : stringField(row, "key");
      if (key !== undefined && key !== "") keys.add(key);
    }
    total = pagingTotal(asRecord(outcome.parsed)?.["paging"]);
    if (components.length < PAGE_SIZE || pages * PAGE_SIZE >= total) break;
  }
  return { keys: [...keys].sort(byCodeUnit), listed: tally.completeKeys(), bytes, total, pages };
}

function sameKeys(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((key, i) => key === b[i]);
}

/**
 * Reads the project list. One of several pages is read twice, and counts as complete only when both
 * reads agree: a project removed between two pages moves the later ones up, so a live project can be
 * missed, and one added meanwhile keeps the total. The removed project is then in the first read
 * only.
 */
export async function listProjects(
  get: (path: string) => Promise<FetchOutcome>,
  organization: string,
  truncation: Truncation,
): Promise<ProjectList> {
  const first = await walkProjects(get, organization);
  truncation.check("project_list_limit", first.total);
  if (first.pages === 1 || first.listed === null) return first;
  const second = await walkProjects(get, organization);
  const agree = second.listed !== null && sameKeys(first.keys, second.keys);
  return {
    keys: first.keys,
    listed: agree ? first.listed : null,
    bytes: first.bytes + second.bytes,
  };
}

export interface RunProjects {
  readonly keys: string[];
  /** The last key of this run when more follow. */
  readonly after: string | undefined;
  readonly left: number;
}

/**
 * The next projects after the cursor's key, or from the top when none is left. The place is a key,
 * not a position, so a project that came or went between runs does not move it.
 */
export function projectsForRun(sorted: readonly string[], cursor: string | null): RunProjects {
  const after = decodeNimbusJsonCursorObject(cursor, CURSOR_PREFIX)?.["after"];
  let rest = typeof after === "string" ? sorted.filter((key) => key > after) : sorted;
  if (rest.length === 0) rest = sorted;
  const keys = rest.slice(0, PROJECTS_PER_RUN);
  const left = rest.length - keys.length;
  return { keys, after: left > 0 ? keys.at(-1) : undefined, left };
}

export function sonarCursor(after: string | undefined): string {
  return encodeNimbusJsonCursor(CURSOR_PREFIX, {
    pass: 1,
    ...(after === undefined ? {} : { after }),
  });
}
