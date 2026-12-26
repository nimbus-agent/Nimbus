import { syncPassCursorSuccess } from "../sync/pass-cursor-sync-result.ts";
import { requestFailed, unexpectedAnswer } from "../sync/request-failed.ts";
import { type Syncable, type SyncContext, type SyncResult, syncNoopResult } from "../sync/types.ts";
import { connectorFetch, type FetchOutcome } from "./_lib/fetch-outcome.ts";
import { trimTrailingSlash } from "./_lib/field-helpers.ts";
import { type DagsterFlatJob, mapDagsterJobToItem } from "./dagster-job-mapping.ts";
import { syncDagsterRuns } from "./dagster-runs.ts";
import { encodeNimbusJsonCursor } from "./nimbus-json-cursor.ts";
import { asRecord, stringField } from "./unknown-record.ts";

const SERVICE_ID = "dagster";
const CURSOR_PREFIX = "nimbus-dagster1:";
// The repositories query returns every repo + its jobs in one response (not
// cursor-paginated), so a single forward pass per cycle is enough. The cap is a
// defensive bound on a pathologically large catalog — mirrors sibling page caps.
const MAX_JOBS = 2000;

type DagsterCursorV1 = { pass: number };

function pass1Cursor(): string {
  return encodeNimbusJsonCursor(CURSOR_PREFIX, { pass: 1 } satisfies DagsterCursorV1);
}

const JOBS_QUERY = `
query NimbusJobs {
  repositoriesOrError {
    __typename
    ... on RepositoryConnection {
      nodes {
        name
        location { name }
        pipelines { id name description isJob tags { key value } }
      }
    }
    ... on PythonError { message }
  }
}
`;

export type DagsterSyncableOptions = {
  ensureDagsterMcpRunning: () => Promise<void>;
};

interface DagsterCreds {
  readonly baseUrl: string;
  readonly apiToken: string;
}

async function loadCreds(ctx: SyncContext): Promise<DagsterCreds | null> {
  const baseUrl = (await ctx.getSecret("base_url"))?.trim() ?? "";
  const apiToken = (await ctx.getSecret("api_token"))?.trim() ?? "";
  // Both keys are required for spawn/sync to keep wiring uniform — a keyless
  // self-hosted OSS Dagster still gets a placeholder api_token.
  if (baseUrl === "" || apiToken === "") {
    return null;
  }
  return { baseUrl: trimTrailingSlash(baseUrl), apiToken };
}

/**
 * POST the GraphQL query. Mirrors Wiz's GraphQL handling: an HTTP 200 carrying a
 * top-level `errors` array is NOT success: it comes back as `unexpected`.
 */
type DagsterOutcome = FetchOutcome | { readonly kind: "unexpected"; readonly bytes: number };

/** POSTs the query; see {@link DagsterOutcome}. */
async function dagsterGraphql(
  ctx: SyncContext,
  creds: DagsterCreds,
  query: string = JOBS_QUERY,
  variables?: Record<string, unknown>,
): Promise<DagsterOutcome> {
  const outcome = await connectorFetch(ctx, SERVICE_ID, `${creds.baseUrl}/graphql`, {
    method: "POST",
    headers: {
      "Dagster-Cloud-Api-Token": creds.apiToken,
      "Content-Type": "application/json",
      Accept: "application/json",
    },
    body: JSON.stringify(variables === undefined ? { query } : { query, variables }),
  });
  if (outcome.kind !== "ok") {
    return outcome;
  }
  const envelope = outcome.parsed as { data?: unknown; errors?: unknown };
  if (envelope.errors !== undefined) {
    ctx.logger.warn({ serviceId: SERVICE_ID, errors: envelope.errors }, "dagster graphql errors");
    return { kind: "unexpected", bytes: outcome.bytes };
  }
  return { kind: "ok", parsed: envelope.data ?? {}, bytes: outcome.bytes };
}

/**
 * Flatten one repository node's `pipelines[]` into `out`, returning `true` once
 * the `MAX_JOBS` cap is reached so the caller can stop walking repositories.
 */
function flattenRepoPipelines(node: unknown, out: DagsterFlatJob[]): boolean {
  const repo = asRecord(node);
  if (repo === undefined) {
    return false;
  }
  const repository = stringField(repo, "name") ?? "";
  const locationRow = asRecord(repo["location"]);
  const location = locationRow === undefined ? null : (stringField(locationRow, "name") ?? null);
  const pipelines = repo["pipelines"];
  if (!Array.isArray(pipelines)) {
    return false;
  }
  for (const p of pipelines) {
    const raw = asRecord(p);
    if (raw === undefined) {
      continue;
    }
    const name = stringField(raw, "name");
    if (name === undefined || name === "") {
      continue;
    }
    out.push({ name, repository, location, raw });
    if (out.length >= MAX_JOBS) {
      return true;
    }
  }
  return false;
}

function isPythonError(data: unknown): boolean {
  const repos = asRecord(asRecord(data)?.["repositoriesOrError"]);
  return repos?.["__typename"] === "PythonError";
}

/**
 * Flatten `data.repositoriesOrError.nodes[].pipelines[]` into per-job entries,
 * each carrying its repository + location. A `PythonError` typename (or a
 * missing connection) yields an empty list; `sync` fails the run on a `PythonError`
 * before it gets here.
 */
export function flattenJobs(parsed: unknown): DagsterFlatJob[] {
  const root = asRecord(parsed) ?? {};
  const repos = asRecord(root["repositoriesOrError"]) ?? {};
  if (repos["__typename"] === "PythonError") {
    return [];
  }
  const nodes = repos["nodes"];
  if (!Array.isArray(nodes)) {
    return [];
  }
  const out: DagsterFlatJob[] = [];
  for (const node of nodes) {
    if (flattenRepoPipelines(node, out)) {
      break;
    }
  }
  return out;
}

export function createDagsterSyncable(options: DagsterSyncableOptions): Syncable {
  return {
    serviceId: SERVICE_ID,
    defaultIntervalMs: 10 * 60 * 1000,
    initialSyncDepthDays: 30,
    async sync(ctx: SyncContext, cursor: string | null): Promise<SyncResult> {
      const t0 = performance.now();
      await options.ensureDagsterMcpRunning();
      const creds = await loadCreds(ctx);
      if (creds === null) {
        return syncNoopResult(cursor, t0);
      }

      // The repositories query returns the full repo+job catalog in one
      // response — a single forward pass per cycle. A GraphQL-level error
      // (a top-level `errors` array, or a `PythonError` for the repositories) or an
      // HTTP error fails the run.
      const outcome = await dagsterGraphql(ctx, creds);
      let totalBytes = outcome.bytes;
      if (outcome.kind === "unexpected") {
        throw unexpectedAnswer("dagster jobs query");
      }
      if (outcome.kind !== "ok") {
        throw requestFailed("dagster jobs query", outcome);
      }
      // A `PythonError` in place of the repositories is the query failing. Its message stays out.
      if (isPythonError(outcome.parsed)) {
        throw unexpectedAnswer("dagster jobs query");
      }

      const now = Date.now();
      let totalUpserted = 0;
      for (const job of flattenJobs(outcome.parsed)) {
        const mapped = mapDagsterJobToItem(job, { baseUrl: creds.baseUrl, syncedAt: now });
        if (mapped === null) {
          continue;
        }
        ctx.upsertItem(mapped);
        totalUpserted += 1;
      }

      // Runs are a best-effort second pass: a failure here never fails the job sync.
      try {
        const runs = await syncDagsterRuns(
          ctx,
          async (query, variables) => {
            const res = await dagsterGraphql(ctx, creds, query, variables);
            return res.kind === "unexpected" ? { kind: "parse_error", bytes: res.bytes } : res;
          },
          creds.baseUrl,
          now,
        );
        totalUpserted += runs.upserted;
        totalBytes += runs.bytes;
      } catch (err) {
        ctx.logger.warn({ serviceId: SERVICE_ID, err }, "dagster run sync failed");
      }

      return syncPassCursorSuccess(t0, totalBytes, pass1Cursor(), totalUpserted);
    },
  };
}
