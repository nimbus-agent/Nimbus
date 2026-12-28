import { syncPassCursorSuccess } from "../sync/pass-cursor-sync-result.ts";
import { awsCliFailed, notJson } from "../sync/request-failed.ts";
import {
  type Syncable,
  type SyncContext,
  type SyncRequestFailedError,
  type SyncResult,
  syncNoopResult,
} from "../sync/types.ts";
import {
  awsCliJson,
  awsCredentialsExtra,
  awsNextToken,
  parseAwsReply,
  parseJson,
  type RunAwsCli,
} from "./_lib/aws-cli.ts";
import { mapAthenaTableToItem } from "./athena-table-mapping.ts";
import { encodeNimbusJsonCursor } from "./nimbus-json-cursor.ts";
import { asRecord, extractArray, nonEmptyStringField } from "./unknown-record.ts";

const SERVICE_ID = "athena";
const CURSOR_PREFIX = "nimbus-athena1:";

// Page caps — single forward pass per cycle (mirrors BigQuery's caps).
const MAX_CATALOGS = 50;
const MAX_DATABASES_PER_CATALOG = 200;
const MAX_TABLES_PER_DATABASE = 500;
const PAGE_SIZE = 50;

type AthenaCursorV1 = { pass: number };

function pass1Cursor(): string {
  return encodeNimbusJsonCursor(CURSOR_PREFIX, { pass: 1 } satisfies AthenaCursorV1);
}

export type { RunAwsCli };

export type AthenaSyncableOptions = {
  ensureAthenaMcpRunning: () => Promise<void>;
  /** Override the AWS-CLI runner (dependency injection for tests). */
  runAwsCli?: RunAwsCli;
};

function entryName(entry: unknown, key: string): string | null {
  return nonEmptyStringField(asRecord(entry) ?? {}, key) ?? null;
}

interface ListResult {
  readonly items: string[];
  readonly bytes: number;
  /** Why page 0 failed, else null. Only the catalog list throws it. */
  readonly failure: SyncRequestFailedError | null;
}

/** Append the ids on a single result page into `items`, respecting `cap`. */
function collectPageIds(
  parsed: unknown,
  resultKey: string,
  idOf: (entry: unknown) => string | null,
  cap: number,
  items: string[],
): void {
  for (const entry of extractArray(parsed, resultKey)) {
    if (items.length >= cap) {
      return;
    }
    const id = idOf(entry);
    if (id !== null) {
      items.push(id);
    }
  }
}

/** Walk a paginated `aws athena list-*` command, collecting one string id per entry. */
async function collectPaged(
  run: RunAwsCli,
  ctx: SyncContext,
  what: string,
  baseArgs: string[],
  resultKey: string,
  idOf: (entry: unknown) => string | null,
  cap: number,
): Promise<ListResult> {
  const items: string[] = [];
  let bytes = 0;
  let token: string | null = null;
  let page = 0;
  while (items.length < cap) {
    const args = [...baseArgs, "--max-results", String(PAGE_SIZE)];
    if (token !== null && token !== "") {
      args.push("--next-token", token);
    }
    const res = await run(ctx, args);
    bytes += res.text.length;
    if (!res.ok) {
      if (page === 0) {
        return { items, bytes, failure: awsCliFailed(what, res.stderr) };
      }
      break;
    }
    const parsed = parseAwsReply(res.text);
    if (parsed === undefined && page === 0) {
      return { items, bytes, failure: notJson(what) };
    }
    collectPageIds(parsed, resultKey, idOf, cap, items);
    token = awsNextToken(parsed, "NextToken");
    page += 1;
    if (token === null) {
      break;
    }
  }
  return { items, bytes, failure: null };
}

/** One catalog's databases (`aws athena list-databases`), paginated and capped. */
function listCatalogDatabases(
  run: RunAwsCli,
  ctx: SyncContext,
  catalog: string,
): Promise<ListResult> {
  return collectPaged(
    run,
    ctx,
    "aws athena list-databases",
    ["athena", "list-databases", "--catalog-name", catalog],
    "DatabaseList",
    (entry) => entryName(entry, "Name"),
    MAX_DATABASES_PER_CATALOG,
  );
}

interface WalkResult {
  readonly upserted: number;
  readonly bytes: number;
}

interface PageUpsert {
  readonly upserted: number;
  readonly seen: number;
}

/** Upsert a single `TableMetadataList` page, capped at `MAX_TABLES_PER_DATABASE`. */
function upsertTablePage(
  ctx: SyncContext,
  parsed: unknown,
  catalog: string,
  database: string,
  now: number,
  seenSoFar: number,
): PageUpsert {
  let upserted = 0;
  let seen = seenSoFar;
  for (const entry of extractArray(parsed, "TableMetadataList")) {
    if (seen >= MAX_TABLES_PER_DATABASE) {
      break;
    }
    seen += 1;
    const mapped = mapAthenaTableToItem(entry, { catalog, database, syncedAt: now });
    if (mapped !== null) {
      ctx.upsertItem(mapped);
      upserted += 1;
    }
  }
  return { upserted, seen };
}

async function walkDatabaseTables(
  run: RunAwsCli,
  ctx: SyncContext,
  catalog: string,
  database: string,
  now: number,
): Promise<WalkResult> {
  let upserted = 0;
  let bytes = 0;
  let token: string | null = null;
  let seen = 0;

  while (seen < MAX_TABLES_PER_DATABASE) {
    const args = [
      "athena",
      "list-table-metadata",
      "--catalog-name",
      catalog,
      "--database-name",
      database,
      "--max-results",
      String(PAGE_SIZE),
    ];
    if (token !== null && token !== "") {
      args.push("--next-token", token);
    }
    const res = await run(ctx, args);
    bytes += res.text.length;
    if (!res.ok) {
      break;
    }
    const parsed = parseJson(res.text);
    const page = upsertTablePage(ctx, parsed, catalog, database, now, seen);
    upserted += page.upserted;
    seen = page.seen;
    token = awsNextToken(parsed, "NextToken");
    if (token === null) {
      break;
    }
  }
  return { upserted, bytes };
}

export function createAthenaSyncable(options: AthenaSyncableOptions): Syncable {
  const run = options.runAwsCli ?? awsCliJson;
  return {
    serviceId: SERVICE_ID,
    defaultIntervalMs: 10 * 60 * 1000,
    initialSyncDepthDays: 30,
    async sync(ctx: SyncContext, cursor: string | null): Promise<SyncResult> {
      const t0 = performance.now();
      await options.ensureAthenaMcpRunning();

      // Athena (Tier-3, metadata-only) reuses the existing AWS credentials.
      const extra = await awsCredentialsExtra(ctx);
      if (extra === null) {
        return syncNoopResult(cursor, t0);
      }

      const now = Date.now();
      const catalogs = await collectPaged(
        run,
        ctx,
        "aws athena list-data-catalogs",
        ["athena", "list-data-catalogs"],
        "DataCatalogsSummary",
        (entry) => entryName(entry, "CatalogName"),
        MAX_CATALOGS,
      );
      let totalBytes = catalogs.bytes;
      if (catalogs.failure !== null) {
        throw catalogs.failure;
      }

      let totalUpserted = 0;
      for (const catalog of catalogs.items) {
        const databases = await listCatalogDatabases(run, ctx, catalog); // NOSONAR S9382: one `aws` CLI child process at a time (the only throttle on these AWS calls) - Promise.all would spawn one per catalog, up to MAX_CATALOGS at once
        totalBytes += databases.bytes;
        for (const database of databases.items) {
          const res = await walkDatabaseTables(run, ctx, catalog, database, now); // NOSONAR S9382: one `aws` CLI child process at a time - each walk paginates on the previous page's NextToken, and Promise.all would spawn up to MAX_DATABASES_PER_CATALOG walks at once
          totalUpserted += res.upserted;
          totalBytes += res.bytes;
        }
      }

      return syncPassCursorSuccess(t0, totalBytes, pass1Cursor(), totalUpserted);
    },
  };
}
