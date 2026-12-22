import { afterEach, beforeEach } from "bun:test";
import { createRpcFixture, type RpcFixture } from "../../../../test/helpers/rpc-harness.ts";
import type { NimbusVault } from "../../../vault/nimbus-vault.ts";
import type { ConnectorRpcHandlerContext } from "../context.ts";

export type SyncSchedulerStub = ConnectorRpcHandlerContext["syncScheduler"];

export function makeSchedulerStub(): {
  stub: SyncSchedulerStub;
  calls: { unregistered: string[] };
} {
  const calls = { unregistered: [] as string[] };
  const stub = {
    unregister: (id: string): void => void calls.unregistered.push(id),
    syncableFor: (): undefined => undefined,
  } as unknown as SyncSchedulerStub;
  return { stub, calls };
}

/** One test file's own state and hooks. Call it once, at the top of the file. */
export function setupRemovalTests() {
  // ---------------------------------------------------------------------------
  // Fixture helpers
  // ---------------------------------------------------------------------------
  let fixture: RpcFixture;

  beforeEach(() => {
    fixture = createRpcFixture();
  });

  afterEach(() => {
    fixture.cleanup();
  });

  /** Register a connector in the scheduler so requireRegisteredSchedulerServiceId passes. */
  function registerConnector(serviceId: string): void {
    fixture.localIndex.ensureConnectorSchedulerRegistration(serviceId, 60_000, 1_700_000_000_000);
  }

  function buildCtx(
    rec: Record<string, unknown> | undefined,
    scheduler?: SyncSchedulerStub,
    vault?: NimbusVault,
  ): ConnectorRpcHandlerContext {
    return {
      rec,
      vault: vault ?? fixture.vault,
      localIndex: fixture.localIndex,
      openUrl: async () => {},
      syncScheduler: scheduler,
      connectorMesh: undefined,
      notify: fixture.notify,
    };
  }

  return {
    get fixture() {
      return fixture;
    },
    registerConnector,
    buildCtx,
  };
}
