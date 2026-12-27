import type { SyncContext } from "../sync/types.ts";
import type { FetchOutcome } from "./_lib/fetch-outcome.ts";
import { upsertMapped } from "./_lib/paginated-sync.ts";
import { mapSonarHotspotToItem } from "./sonarqube-hotspot-mapping.ts";
import { type StrayIds, sweepHotspots, WalkTally } from "./sonarqube-sweep.ts";
import { asRecord } from "./unknown-record.ts";

const PAGE_SIZE = 100;
const MAX_PAGES_PER_PROJECT = 10;

/** SonarQube Cloud's three regions (EU, US, AU), the hosts that still take `projectKey`. */
const CLOUD_HOSTS: ReadonlySet<string> = new Set(["sonarcloud.io", "sonarqube.us", "sonarqube.au"]);

/**
 * The project parameter `api/hotspots/search` takes. SonarQube Cloud: `projectKey`. SonarQube Server
 * renamed it to `project` in 10.2 and removed `projectKey` in 2026.6 (SonarSource's
 * `server/sonar-webserver-webapi/.../hotspot/ws/SearchAction.java` changelog), so any base that is not
 * a Cloud host gets `project`; a Server before 10.2 answers 400, which ends the pass (a stated bound).
 */
export function hotspotProjectParam(base: string): "projectKey" | "project" {
  try {
    return CLOUD_HOSTS.has(new URL(base).hostname.toLowerCase()) ? "projectKey" : "project";
  } catch {
    return "project";
  }
}

export interface HotspotPassOptions {
  readonly ctx: SyncContext;
  readonly base: string;
  readonly organization: string;
  readonly now: number;
  readonly strays: StrayIds;
  /** A GET of `<base><path>` with the connector's credentials. */
  readonly get: (path: string) => Promise<FetchOutcome>;
}

export interface HotspotPassOutcome {
  readonly upserted: number;
  readonly deleted: number;
  readonly bytes: number;
}

export interface HotspotPass {
  /** Indexes the hotspots of one batch of projects, with the batch's `scm` project links. */
  run(
    projectKeys: readonly string[],
    scmUrlByProjectKey: ReadonlyMap<string, string>,
  ): Promise<HotspotPassOutcome>;
}

function extractHotspots(parsed: unknown): unknown[] {
  const hotspots = asRecord(parsed)?.["hotspots"];
  return Array.isArray(hotspots) ? hotspots : [];
}

function extractTotal(parsed: unknown): number {
  const total = asRecord(asRecord(parsed)?.["paging"])?.["total"];
  return typeof total === "number" && Number.isFinite(total) ? Math.trunc(total) : 0;
}

/** `ended`: why the pass stops for the rest of the cycle (a 403 or 400, or a thrown request), else null. */
type ProjectWalk = HotspotPassOutcome & { readonly ended: string | null };

/** The GET, with a thrown network error (or timeout) as a value rather than an exception. */
async function getOrThrown(
  get: HotspotPassOptions["get"],
  path: string,
): Promise<FetchOutcome | { kind: "thrown"; bytes: 0; message: string }> {
  try {
    return await get(path);
  } catch (err) {
    return { kind: "thrown", bytes: 0, message: err instanceof Error ? err.message : String(err) };
  }
}

/**
 * The hotspot read pass of one sync cycle. Per project, `GET api/hotspots/search` with no status
 * filter (so a hotspot reviewed anywhere reaches the index), 100 per page, at most 10 pages. A 403 or
 * 400 (SonarQube Cloud refuses a scoped organization token there; an old Server refuses `project`)
 * ends the pass for the rest of the cycle with one log line, as does a request that throws (a network
 * error or timeout), so it never fails the sync; any other failure ends that project's walk.
 * Neither touches the issue walk's result. A project read to the end loses its stored hotspots
 * still to review that were not in the answer.
 */
export function createHotspotPass(options: HotspotPassOptions): HotspotPass {
  const param = hotspotProjectParam(options.base);
  let ended = false;

  async function walkProject(
    projectKey: string,
    scmUrlByProjectKey: ReadonlyMap<string, string>,
  ): Promise<ProjectWalk> {
    const tally = new WalkTally("hotspots");
    let upserted = 0;
    let bytes = 0;
    for (let page = 1; page <= MAX_PAGES_PER_PROJECT; page += 1) {
      const params = new URLSearchParams({
        [param]: projectKey,
        ps: String(PAGE_SIZE),
        p: String(page),
      });
      const outcome = await getOrThrown(options.get, `/api/hotspots/search?${params.toString()}`);
      bytes += outcome.bytes;
      if (outcome.kind === "thrown") {
        return { upserted, deleted: 0, bytes, ended: `the request failed: ${outcome.message}` };
      }
      if (outcome.kind === "http_error" && (outcome.status === 403 || outcome.status === 400)) {
        return {
          upserted,
          deleted: 0,
          bytes,
          ended: `api/hotspots/search answered ${outcome.status}`,
        };
      }
      if (outcome.kind !== "ok") {
        return { upserted, deleted: 0, bytes, ended: null };
      }
      tally.page(outcome.parsed);
      const hotspots = extractHotspots(outcome.parsed);
      upserted += upsertMapped(options.ctx, hotspots, (h) => {
        const row = mapSonarHotspotToItem(h, {
          baseUrl: options.base,
          organization: options.organization,
          syncedAt: options.now,
          scmUrlByProjectKey,
          walkedProjectKey: projectKey,
        });
        options.strays.note(options.strays.hotspots, row);
        return row;
      });
      if (hotspots.length < PAGE_SIZE || page * PAGE_SIZE >= extractTotal(outcome.parsed)) {
        break;
      }
    }
    const seen = tally.completeKeys();
    const deleted = seen === null ? 0 : sweepHotspots(options.ctx, projectKey, seen);
    return { upserted, deleted, bytes, ended: null };
  }

  return {
    async run(projectKeys, scmUrlByProjectKey) {
      let upserted = 0;
      let deleted = 0;
      let bytes = 0;
      for (const projectKey of projectKeys) {
        if (ended) break;
        // One project at a time: a refusal must stop the projects after it.
        const walk = await walkProject(projectKey, scmUrlByProjectKey);
        upserted += walk.upserted;
        deleted += walk.deleted;
        bytes += walk.bytes;
        if (walk.ended !== null) {
          ended = true;
          options.ctx.logger.warn(
            { serviceId: "sonarqube", reason: walk.ended },
            `sonarqube hotspot pass ended for this cycle: ${walk.ended}`,
          );
        }
      }
      return { upserted, deleted, bytes };
    },
  };
}
