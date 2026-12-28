import { afterEach, beforeEach, expect } from "bun:test";
import * as spawners from "../../../../src/connectors/lazy-mesh/connector-spawns.ts";
import {
  type CredentialSpawners,
  ensureCredentialConnectorsRunning,
} from "../../../../src/connectors/lazy-mesh/credential-orchestration.ts";
import type { MeshSpawnContext } from "../../../../src/connectors/lazy-mesh/slot.ts";
import { createMockVault } from "../../../../src/vault/mock.ts";

export function makeCtx(): {
  ctx: MeshSpawnContext;
  vault: ReturnType<typeof createMockVault>;
} {
  const vault = createMockVault();
  const ctx: MeshSpawnContext = {
    vault,
    sandboxCwd: "/tmp/nimbus-test-sandbox",
    clearLazyIdle: () => undefined,
    getLazyClient: () => undefined,
    setLazyClient: () => undefined,
    bumpToolsEpoch: () => undefined,
    scheduleLazyDisconnect: () => undefined,
  };
  return { ctx, vault };
}

/** `ensureGoogleDriveMcp` is recorded as `google-drive`, `ensurePhase3BundleMcp` as `phase3`. */
function recordedName(spawner: string): string {
  return spawner
    .replace(/^ensure/, "")
    .replace(/(Bundle)?Mcp$/, "")
    .replaceAll(/(?<=[a-z])(?=[A-Z])/g, "-")
    .toLowerCase();
}

/** One test file's own state and hooks. Call it once, at the top of the file. */
export function setupCredentialOrchestrationTests() {
  const spawnCalls: Array<string> = [];

  // One for every spawner there is, so a new slot's is recorded too.
  const recorderSpawners = Object.fromEntries(
    Object.keys(spawners)
      .filter((name) => name.startsWith("ensure"))
      .map((name) => [name, () => Promise.resolve(spawnCalls.push(recordedName(name)))]),
  ) as unknown as CredentialSpawners;

  async function runOrchestration(ctx: MeshSpawnContext): Promise<void> {
    await ensureCredentialConnectorsRunning(ctx, recorderSpawners);
  }

  beforeEach(() => {
    spawnCalls.length = 0;
  });

  afterEach(() => {
    spawnCalls.length = 0;
  });

  function expectRanToCompletion(): void {
    const names = spawnCalls.map((c) => c);
    expect(names).toContain("obsidian");
    expect(names).toContain("phase3");
  }

  return { spawnCalls, runOrchestration, expectRanToCompletion };
}
