// Shared by the `connector.auth` test files: a fresh index and vault per test, and the contexts they drive.
import { Database } from "bun:sqlite";
import { afterEach, beforeEach, expect } from "bun:test";
import {
  type ConnectorServiceId,
  defaultSyncIntervalMsForService,
} from "../../../connectors/connector-catalog.ts";
import type { ProbeVerdict } from "../../../connectors/credential-probe.ts";
import { LocalIndex } from "../../../index/local-index.ts";
import { createMockVault } from "../../../vault/mock.ts";
import type { NimbusVault } from "../../../vault/nimbus-vault.ts";
import { handleConnectorAuth } from "../auth.ts";
import type {
  ConnectorRpcHandlerContext,
  ConnectorRpcHit,
  OAuthClientConfigResolver,
} from "../context.ts";

export function registered(id: ConnectorServiceId): string {
  return `register:${id}@${String(defaultSyncIntervalMsForService(id))}`;
}

/**
 * The one registration was stamped with the wall-clock time of the auth call itself, which a new
 * connector stores as its `next_sync_at`. A stamp one interval ahead (first sync a whole interval
 * late) or of `0` (a 1970 due time) leaves the plan and the result unchanged, so only this check
 * catches either. Bracketing the call depends on ordering alone, never on how fast the runner is.
 */
export function expectStampedDuring(
  stamps: readonly number[],
  before: number,
  after: number,
): void {
  expect(stamps.length).toBeGreaterThan(0);
  for (const stamp of stamps) expect(stamp >= before && stamp <= after).toBe(true);
}

export function success(
  id: ConnectorServiceId,
  verified: "verified" | "unverified" | null = null,
): ConnectorRpcHit {
  return { kind: "hit", value: { ok: true, serviceId: id, scopesGranted: [], verified } };
}

export async function refusal(ctx: ConnectorRpcHandlerContext): Promise<unknown> {
  try {
    await handleConnectorAuth(ctx);
  } catch (e) {
    return e;
  }
  throw new Error("expected connector.auth to refuse");
}

/** One test file's own state and hooks. Call it once, at the top of the file. */
export function setupConnectorAuthTests() {
  let db: Database;
  let localIndex: LocalIndex;
  let vault: NimbusVault;

  beforeEach(() => {
    db = new Database(":memory:");
    LocalIndex.ensureSchema(db);
    localIndex = new LocalIndex(db);
    vault = createMockVault();
  });

  afterEach(() => {
    try {
      db.close();
    } catch {
      /* ignore */
    }
  });

  function ctxFor(
    service: string,
    resolve?: OAuthClientConfigResolver,
  ): ConnectorRpcHandlerContext {
    return {
      rec: { service },
      vault,
      localIndex,
      openUrl: async () => {},
      syncScheduler: undefined,
      connectorMesh: undefined,
      ...(resolve === undefined ? {} : { resolveOAuthClientConfig: resolve }),
    };
  }

  /**
   * A context whose vault, scheduler registration and probe seams all log into `seq`. Each
   * registration's `now` argument goes into `stamps`, kept out of `seq` so a plan stays a fixed list.
   */
  function recordingCtx(
    service: string,
    fields: Record<string, unknown>,
    seq: string[],
    verdict: ProbeVerdict | null = null,
    stamps: number[] = [],
  ): ConnectorRpcHandlerContext {
    const inner = createMockVault();
    const recordingVault: NimbusVault = {
      get: (key) => inner.get(key),
      listKeys: (prefix) => inner.listKeys(prefix),
      set: async (key, value) => {
        seq.push(`write:${key}=${value}`);
        await inner.set(key, value);
      },
      delete: async (key) => {
        seq.push(`delete:${key}`);
        await inner.delete(key);
      },
    };
    const recordingIndex = {
      ensureConnectorSchedulerRegistration: (id: string, intervalMs: number, now: number): void => {
        seq.push(`register:${id}@${String(intervalMs)}`);
        stamps.push(now);
      },
      getDatabase: () => db,
      clearConnectorSyncCursor: (id: string): void => {
        seq.push(`clear:${id}`);
      },
    } as unknown as LocalIndex;
    return {
      rec: { service, ...fields },
      vault: recordingVault,
      localIndex: recordingIndex,
      openUrl: async () => {
        throw new Error(`OAuth was attempted for ${service}`);
      },
      syncScheduler: undefined,
      connectorMesh: undefined,
      runCredentialProbe: async (id) => {
        seq.push(`probe:${id}`);
        return verdict;
      },
      appendProbeEgress: (id) => {
        seq.push(`egress:${id}`);
      },
    };
  }

  return {
    get db(): Database {
      return db;
    },
    ctxFor,
    recordingCtx,
  };
}
