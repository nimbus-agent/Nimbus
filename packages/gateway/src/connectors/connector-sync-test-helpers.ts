import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import os from "node:os";
import pino from "pino";

import { LocalIndex } from "../index/local-index.ts";
import { ensureFullSqlite } from "../platform/sqlite-runtime.ts";
import { ProviderRateLimiter } from "../sync/rate-limiter.ts";
import {
  buildLocalOnlySyncCapabilities,
  buildSyncCapabilities,
  type SyncCapabilities,
  type SyncCapabilityDeps,
  unboundSyncCapabilities,
} from "../sync/sync-capabilities.ts";
import type { Syncable, SyncContext, SyncResult } from "../sync/types.ts";
import type { NimbusVault } from "../vault/nimbus-vault.ts";
import type { ConnectorServiceId } from "./connector-catalog.ts";

export type LocalOnlySyncServiceId = "blame" | "filesystem" | "obsidian" | "openapi" | "trivy";
// A Set, so membership is `has` rather than `includes` — which also removes the
// `as LocalOnlySyncServiceId` the array form needed at the call site to narrow a
// wider ConnectorServiceId, i.e. a cast that asserted the very thing being tested.
const LOCAL_ONLY_SYNC_SERVICE_IDS: ReadonlySet<string> = new Set<LocalOnlySyncServiceId>([
  "blame",
  "filesystem",
  "obsidian",
  "openapi",
  "trivy",
]);

export const EMPTY_NIMBUS_VAULT: NimbusVault = {
  set: async () => {},
  get: () => Promise.resolve(null),
  delete: async () => {},
  listKeys: () => Promise.resolve([]),
};

export function createMemoryIndexDb(): Database {
  ensureFullSqlite();
  const db = new Database(":memory:");
  LocalIndex.ensureSchema(db);
  return db;
}

export function createStubVault(entries: Readonly<Record<string, string | null>>): NimbusVault {
  return {
    set: async () => {},
    get: (k: string) => Promise.resolve(Object.hasOwn(entries, k) ? (entries[k] ?? null) : null),
    delete: async () => {},
    listKeys: () => Promise.resolve([]),
  };
}

export function silentSyncContextExtras(): Pick<
  SyncContext,
  | "logger"
  | "rateLimiter"
  | "sandboxCwd"
  | "credentialFor"
  | "runTeamList"
  | "depth"
  | "getSecret"
  | "getSharedSecret"
  | "scopedVaultView"
  | "accessToken"
  | "deleteItem"
  | "deleteItemById"
  | "listChildItems"
  | "countItems"
  | "itemExists"
  | "bodyFetchState"
  | "itemMetadata"
  | "listIndexedMetadataValues"
  | "listIndexedMetadataValuesForOrigin"
  | "prEnrichCandidates"
  | "githubOpenRecheckCandidates"
  | "storedGithubItem"
  | "upsertBlameLines"
  | "prFileCandidates"
  | "recordPrChangedFiles"
  | "writeObsidianVault"
  | "writeApiEndpointsForSpec"
  | "pruneBlameForFile"
  | "replaceWorkSnapshot"
  | "setChatReadMarkers"
  | "replaceItemSet"
  | "upsertItem"
  | "resolvePerson"
  | "writeBatch"
> {
  return {
    // UNBOUND by default: these throw a named error if a test reaches one without having said
    // which service it is. Callers that DO have a db and vault should pass them — see the
    // overload below — or build the context with `syncTestContext(db, vault, serviceId)`.
    ...unboundSyncCapabilities(),
    logger: pino({ level: "silent" }),
    rateLimiter: new ProviderRateLimiter(),
    // Wave 7b SyncContext members — personal-credential defaults for sync tests.
    sandboxCwd: os.tmpdir(),
    credentialFor: () => ({ credential: "personal" }),
    runTeamList: () => Promise.resolve([]),
    // Connector sync tests exercise the full-body path unless a test overrides it.
    depth: "full",
  };
}

/**
 * @param serviceId Binds the scoped capabilities to that connector, exactly as
 * `sync/scheduler.ts` does in production. Omit it only for a test that never reaches a capability:
 * the unbound set THROWS a named error rather than returning undefined, so a test that does reach
 * one fails loudly instead of silently reading no secret and asserting a happy path.
 */
/**
 * The capability half of a test context, bound to a real service. For tests that build their
 * context as an object literal rather than through `syncTestContext` — spread it AFTER
 * `silentSyncContextExtras()`, whose defaults are the throwing unbound set.
 */
export function boundTestCapabilities(
  db: Database,
  vault: NimbusVault,
  serviceId: ConnectorServiceId,
): SyncCapabilities {
  return buildSyncCapabilities({ vault, db, depth: "full" }, serviceId);
}

/**
 * The three capability sets a test context can carry, chosen the same way `sync/scheduler.ts`
 * chooses in production: no service named at all → the throwing unbound set; a LOCAL-ONLY
 * syncable → the local-only set (no egress capability at all); anything else → the full bound set.
 * Written as guarded returns so the three cases are three statements, not one expression.
 */
function buildCapsFor(
  serviceId: ConnectorServiceId | LocalOnlySyncServiceId | undefined,
  capDeps: SyncCapabilityDeps,
): SyncCapabilities {
  if (serviceId === undefined) return unboundSyncCapabilities();
  if (LOCAL_ONLY_SYNC_SERVICE_IDS.has(serviceId)) {
    return buildLocalOnlySyncCapabilities(capDeps, serviceId as LocalOnlySyncServiceId);
  }
  return buildSyncCapabilities(capDeps, serviceId as ConnectorServiceId);
}

export function syncTestContext(
  db: Database,
  vault: NimbusVault,
  serviceId?: ConnectorServiceId | LocalOnlySyncServiceId,
  /** Pass depth HERE, never by overriding `.depth` on the result — see SyncCapabilityDeps.depth. */
  depth: "metadata_only" | "summary" | "full" = "full",
  /** Likewise: `upsertItem` closes over this, so overriding it on the result does not reach it. */
  resolveServiceId?: SyncCapabilityDeps["resolveServiceId"],
): SyncContext {
  const extras = {
    ...silentSyncContextExtras(),
    depth,
    ...(resolveServiceId === undefined ? {} : { resolveServiceId }),
  };
  const capDeps = {
    vault,
    db,
    depth,
    ...(resolveServiceId === undefined ? {} : { resolveServiceId }),
  };
  const caps = buildCapsFor(serviceId, capDeps);
  // `extras` carries the UNBOUND capability set as its default, so it must be spread FIRST — the
  // bound `caps` are the override, not the other way round. Reversed, every test silently got the
  // throwing capabilities back and 889 of them failed at once.
  return { ...extras, ...caps };
}

export function expectSyncNoopResult(
  r: Pick<SyncResult, "itemsUpserted" | "itemsDeleted" | "cursor">,
): void {
  expect(r.itemsUpserted).toBe(0);
  expect(r.itemsDeleted).toBe(0);
  expect(r.cursor).toBeNull();
}

export function expectServiceItemCount(db: Database, service: string, count: number): void {
  // db.query() is cache-managed by bun:sqlite and released on close; a bare
  // db.prepare() here left the database file pinned open for every connector
  // test that called this helper (#969).
  const row = db.query("SELECT COUNT(*) AS c FROM item WHERE service = ?").get(service) as {
    c: number;
  };
  expect(row.c).toBe(count);
}

export function testConnectorSyncNoop(
  name: string,
  createSyncable: () => Syncable,
  noopVault: NimbusVault,
): void {
  test(name, async () => {
    const db = createMemoryIndexDb();
    const sync = createSyncable();
    // Bind to the syncable's OWN declared service rather than a name derived from the test file:
    // the syncable is the authority on which connector it is.
    const r = await sync.sync(
      syncTestContext(db, noopVault, sync.serviceId as ConnectorServiceId),
      null,
    );
    expectSyncNoopResult(r);
  });
}

export type SyncTestFetchParams = Parameters<typeof fetch>;

export function urlFromFetchInput(input: Parameters<typeof fetch>[0]): string {
  if (typeof input === "string") {
    return input;
  }
  if (input instanceof URL) {
    return input.toString();
  }
  return input.url;
}

/**
 * Answers matching requests itself and passes the rest to whatever fetch the test assigns. Caveat: the
 * installed `fetch` is an accessor, so a test's `globalThis.fetch = ...` assignment replaces the inner
 * fetch rather than the interceptor, and the restore in `describeWithFetchRestore` re-defines it as data.
 */
export type FetchIntercept = { readonly match: string; readonly respond: () => Response };

/** SonarQube sync asks `api/project_links/search` once per project; most tests do not care. */
export const EMPTY_SONAR_LINKS: FetchIntercept = {
  match: "/api/project_links/search",
  respond: () => Response.json({ links: [] }),
};

/** SonarQube sync also asks for resolved/closed vulnerabilities; most tests have none. */
export const EMPTY_SONAR_RESOLVED: FetchIntercept = {
  match: "statuses=RESOLVED",
  respond: () => Response.json({ issues: [], paging: { total: 0, pageIndex: 1, pageSize: 100 } }),
};

/** SonarQube sync also walks each project's security hotspots; most tests have none. */
export const EMPTY_SONAR_HOTSPOTS: FetchIntercept = {
  match: "/api/hotspots/search",
  respond: () => Response.json({ hotspots: [], paging: { total: 0, pageIndex: 1, pageSize: 100 } }),
};

function interceptFetch(intercepts: readonly FetchIntercept[]): void {
  let inner = globalThis.fetch;
  const wrapped = ((input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
    const url = urlFromFetchInput(input);
    const hit = intercepts.find((i) => url.includes(i.match));
    return hit === undefined ? inner(input, init) : Promise.resolve(hit.respond());
  }) as typeof fetch;
  Object.defineProperty(globalThis, "fetch", {
    configurable: true,
    get: () => wrapped,
    set: (f: typeof fetch) => {
      inner = f;
    },
  });
}

export function describeWithFetchRestore(
  name: string,
  fn: () => void,
  intercepts?: readonly FetchIntercept[],
): void {
  describe(name, () => {
    const origFetch = globalThis.fetch;
    if (intercepts !== undefined) {
      beforeEach(() => interceptFetch(intercepts));
    }
    afterEach(() => {
      Object.defineProperty(globalThis, "fetch", {
        configurable: true,
        writable: true,
        value: origFetch,
      });
    });
    fn();
  });
}

/** `describeWithFetchRestore` for SonarQube sync tests: `project_links`, resolved-vulnerability and hotspot requests are answered empty. */
export function describeSonarSyncWithFetchRestore(name: string, fn: () => void): void {
  describeWithFetchRestore(name, fn, [
    EMPTY_SONAR_LINKS,
    EMPTY_SONAR_RESOLVED,
    EMPTY_SONAR_HOTSPOTS,
  ]);
}

/** One query parameter of a captured request URL; throws when no request was captured. */
export function queryParam(url: string | undefined, key: string): string | null {
  if (url === undefined) throw new Error("expected a captured request URL");
  return new URL(url).searchParams.get(key);
}
