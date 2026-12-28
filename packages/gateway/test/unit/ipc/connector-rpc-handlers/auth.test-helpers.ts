import { Database } from "bun:sqlite";
import { expect } from "bun:test";
import { LocalIndex } from "../../../../src/index/local-index.ts";
import type { ConnectorRpcHandlerContext } from "../../../../src/ipc/connector-rpc-handlers/context.ts";
import { loadSchedulerState } from "../../../../src/sync/scheduler-store.ts";
import { MockVault } from "../../../../src/vault/mock.ts";

export function makeCtx(
  rec: Record<string, unknown>,
  vault: MockVault,
  localIndex: LocalIndex,
): ConnectorRpcHandlerContext {
  return {
    rec,
    vault,
    localIndex,
    openUrl: async (_url: string) => {
      throw new Error("openUrl must not be called in PAT/secret connector auth tests");
    },
    syncScheduler: undefined,
    connectorMesh: undefined,
    // Task 3 wires a real credential probe in front of every write for
    // github/gitlab/bitbucket/jenkins/jira. `null` means "no probe
    // registered" — it leaves `verified` at its pre-existing default and
    // keeps this suite offline/deterministic instead of hitting the real
    // provider APIs with fixture tokens.
    runCredentialProbe: async () => null,
  };
}

export function freshDeps(): { db: Database; vault: MockVault; localIndex: LocalIndex } {
  const db = new Database(":memory:");
  LocalIndex.ensureSchema(db);
  const localIndex = new LocalIndex(db);
  const vault = new MockVault();
  return { db, vault, localIndex };
}

export function assertSchedulerRow(db: Database, serviceId: string): void {
  const row = loadSchedulerState(db, serviceId);
  expect(row).not.toBeNull();
  expect(row?.service_id).toBe(serviceId);
}

export async function assertVaultKey(
  vault: MockVault,
  key: string,
  expected: string,
): Promise<void> {
  const val = await vault.get(key);
  expect(val).toBe(expected);
}

export async function assertVaultKeyAbsent(vault: MockVault, key: string): Promise<void> {
  const val = await vault.get(key);
  expect(val).toBeNull();
}

export function assertCredentialRedacted(result: unknown, secret: string): void {
  const json = JSON.stringify(result);
  expect(json).not.toContain(secret);
}
