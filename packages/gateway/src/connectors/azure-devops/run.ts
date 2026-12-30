/** One run of the sync: the sign-in, the rate limit and the clock bound together, and what the run has done so far. */

import { RateLimitError, type SyncContext } from "../../sync/types.ts";
import type { AdoCursor, ProjectState } from "./cursor.ts";
import type { TicketPlace } from "./item-row.ts";
import { type AdoAsk, type AdoCreds, type AdoFetch, adoRequest } from "./request.ts";
import { readTicketTypes, type TicketTypes } from "./types.ts";

// Declared here: the index-lane census resolves a service name within one file only.
const SERVICE_ID = "azure_devops";
const TYPES_MAX_AGE_MS = 24 * 60 * 60_000;

/** The ticket types of each project already read, by organization and project; kept in memory only. */
export type TypesMemory = Map<string, { readonly at: number; readonly types: TicketTypes }>;

type TypesWanted = {
  readonly org: string;
  readonly projectId: string;
  readonly now: number;
  readonly memory: TypesMemory;
};

/** The ticket types of one project, from memory when they were read within the last day. */
export async function typesOf(
  ask: AdoAsk,
  { org, projectId, now, memory }: TypesWanted,
): Promise<TicketTypes> {
  const key = `${org}/${projectId}`;
  const known = memory.get(key);
  if (known !== undefined && now - known.at <= TYPES_MAX_AGE_MS) return known.types;
  const types = await readTicketTypes(ask, projectId);
  memory.set(key, { at: now, types });
  return types;
}

export type AdoRunDeps = {
  readonly ctx: SyncContext;
  readonly creds: AdoCreds;
  readonly state: AdoCursor;
  readonly now: () => number;
  readonly memory: TypesMemory;
  readonly fetch?: AdoFetch | undefined;
  readonly signal: AbortSignal;
};

export class AdoRun {
  readonly ctx: SyncContext;
  readonly org: string;
  readonly state: AdoCursor;
  readonly now: () => number;
  /** Pages of the change streams read in this run. */
  pages = 0;
  /** Lists and single answers about pull requests read in this run. */
  prPages = 0;
  prReads = 0;
  /** Azure DevOps has answered with pull requests in this run. */
  readsCode = false;
  /** Pages of finished builds read in this run. */
  buildPages = 0;
  buildsRead = 0;
  /** Azure DevOps has answered with builds in this run. */
  readsBuilds = false;
  upserted = 0;
  deleted = 0;
  #waitUntil: Date | null = null;
  readonly #deps: AdoRunDeps;

  constructor(deps: AdoRunDeps) {
    this.#deps = deps;
    this.ctx = deps.ctx;
    this.org = deps.creds.org;
    this.state = deps.state;
    this.now = deps.now;
  }

  /** One request. Nothing is written after a stop, so an answer that comes too late is not returned. */
  readonly ask: AdoAsk = async (what, req) => {
    const { creds, now, fetch, signal } = this.#deps;
    await this.ctx.rateLimiter.acquire(SERVICE_ID, 1, signal);
    const answer = await adoRequest(creds, req, { what, now, fetch, signal });
    signal.throwIfAborted();
    if (answer.waitUntil !== null) this.#waitUntil = answer.waitUntil;
    return answer;
  };

  /** Ends the run when Azure DevOps asked for a pause. Called where everything read so far is stored. */
  rest(): void {
    if (this.#waitUntil !== null) throw new RateLimitError(this.#waitUntil);
  }

  async placeOf(project: ProjectState): Promise<TicketPlace> {
    const now = this.now();
    const { memory } = this.#deps;
    const types = await typesOf(this.ask, { org: this.org, projectId: project.id, now, memory });
    return { org: this.org, project, types, now };
  }
}
