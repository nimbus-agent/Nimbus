import { afterEach } from "bun:test";
import os from "node:os";
import pino from "pino";
import { createMemoryVault, openMemoryIndexDatabase } from "../../testing/bun-test-support.ts";
import type { FetchableService } from "../fetch-host-boundary.ts";
import { unboundSyncCapabilities } from "../sync-capabilities.ts";
import type { TargetedFetchDeps } from "../targeted-fetch.ts";
import type { Syncable, SyncRuntimeContext } from "../types.ts";

export type EgressRow = {
  readonly destination: FetchableService;
  readonly sourceType: "sync";
  readonly method: string;
  /** Present only when a client asked for the fetch — see `targetedFetch`'s
   *  `callerLabel`. Absent on the scheduler's own path. */
  readonly sourceId?: string | undefined;
};

/** The outcome marker's row, as the write site hands it to the injected appender. */
export type OutcomeRow = {
  readonly destination: FetchableService;
  readonly authorizingRowHash: string;
  readonly status: string;
  readonly itemId?: string | undefined;
  readonly reason?: string | undefined;
};

export type DepsOverrides = {
  hostMap?: ReadonlyMap<string, FetchableService>;
  /** Full override — takes precedence over `syncable` when both are given. */
  syncableFor?: (service: FetchableService) => Syncable | undefined;
  /** Shorthand: builds a trivial fixture `Syncable` with this `fetchOne` (or none at all). */
  syncable?: { fetchOne?: Syncable["fetchOne"] };
  appendEgress?: (row: EgressRow) => { rowHash: string } | undefined;
  appendOutcome?: (row: OutcomeRow) => undefined;
  warn?: (err: unknown, message: string) => void;
  sleep?: (ms: number) => Promise<void>;
  /** Fake for `ctx.rateLimiter.tryAcquire`. Defaults to always-succeeds-immediately. */
  tryAcquire?: (service: FetchableService) => Promise<boolean>;
  httpOriginFor?: (service: FetchableService) => string | null;
  /** Defaults to always-supported, matching the pre-fix behavior every existing test relies on. */
  urlIsSupported?: (service: FetchableService, url: string) => boolean;
};

/** One test file's own state and hooks. Call it once, at the top of the file. */
export function setupTargetedFetchTests() {
  /**
   * `depsWith()` opens a fresh `:memory:` index database per call (`openMemoryIndexDatabase`) that
   * nothing previously closed — ~28 leaked handles across this file's test run. Tracked here and
   * closed in the module-level `afterEach` below.
   */
  const openedDbs: SyncRuntimeContext["db"][] = [];

  afterEach(() => {
    for (const db of openedDbs.splice(0)) {
      db.close();
    }
  });

  function depsWith(overrides: DepsOverrides = {}): TargetedFetchDeps {
    const hostMap = overrides.hostMap ?? new Map<string, FetchableService>();
    const tryAcquire = overrides.tryAcquire ?? (async () => true);
    const db = openMemoryIndexDatabase();
    openedDbs.push(db);
    const fakeCtx: SyncRuntimeContext = {
      ...unboundSyncCapabilities(),
      db,
      vault: createMemoryVault(),
      logger: pino({ level: "silent" }),
      // A plain object structurally satisfies `SyncRuntimeContext["rateLimiter"]` for the fields this
      // module actually calls (`tryAcquire`) — the same pattern used elsewhere for a fake rate
      // limiter (see connectors/mendeley-sync.test.ts).
      rateLimiter: { tryAcquire } as unknown as SyncRuntimeContext["rateLimiter"],
      // Repo convention (matches scheduler.test.ts): os.tmpdir(), never a hardcoded POSIX path — the
      // Windows CI matrix has no `/tmp`. `targetedFetch` itself never reads this field, but the
      // fixture should still hold a real cross-platform value rather than a platform-specific one.
      sandboxCwd: os.tmpdir(),
      credentialFor: () => ({ credential: "personal" }),
      runTeamList: async () => [],
      depth: "full",
    };

    let syncableFor = overrides.syncableFor;
    if (syncableFor === undefined && overrides.syncable !== undefined) {
      const { fetchOne } = overrides.syncable;
      const fixture: Syncable = {
        serviceId: "fixture",
        defaultIntervalMs: 60_000,
        initialSyncDepthDays: 30,
        async sync() {
          throw new Error("sync() is not exercised by targeted-fetch tests");
        },
        // Spread rather than a direct key so `exactOptionalPropertyTypes` sees the property as
        // ABSENT (not present-with-value-undefined) when no `fetchOne` override is given.
        ...(fetchOne !== undefined ? { fetchOne } : {}),
      };
      syncableFor = () => fixture;
    }

    return {
      hostMap,
      syncableFor: syncableFor ?? (() => undefined),
      contextFor: () => fakeCtx,
      httpOriginFor: overrides.httpOriginFor ?? (() => null),
      appendEgress: overrides.appendEgress ?? (() => undefined),
      appendOutcome: overrides.appendOutcome ?? (() => undefined),
      warn: overrides.warn ?? (() => undefined),
      sleep: overrides.sleep ?? (() => Promise.resolve()),
      urlIsSupported: overrides.urlIsSupported ?? (() => true),
    };
  }

  return { depsWith };
}
