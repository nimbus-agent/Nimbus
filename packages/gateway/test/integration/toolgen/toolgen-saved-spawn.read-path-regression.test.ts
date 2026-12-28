import { describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resolveRuntimeById } from "../../../src/exec/exec-runtimes.ts";
import { reconcileSavedTools } from "../../../src/toolgen/toolgen-boot-reconcile.ts";
import type { GeneratedToolHandle } from "../../../src/toolgen/toolgen-client.ts";
import { TOOLGEN_SIGNING_PUBKEY } from "../../../src/toolgen/toolgen-keypair.ts";
import { getSavedTool } from "../../../src/toolgen/toolgen-saved-repo.ts";
import {
  loadSavedToolsIntoRegistry,
  spawnSavedTool,
} from "../../../src/toolgen/toolgen-saved-spawn.ts";
import { rmDirWithRetry } from "../../helpers/rm-dir-with-retry.ts";
import {
  buildSavedSpawnDeps,
  CAPABILITY_ON,
  fakeLogger,
  type GatewayHandle,
  STUB_PAYLOAD,
  setupToolgenSavedSpawnTests,
} from "./toolgen-saved-spawn.test-helpers.ts";

const scene = setupToolgenSavedSpawnTests();
const { bootGateway, createAndSaveInGatewayA } = scene;

describe("REGRESSION: a changed runtime read path does not break a saved tool", () => {
  test("spawning still succeeds when requiredReadPaths() differs from what created the tool", async () => {
    scene.hits = 0;
    scene.dialed = "";
    const fixture = await createAndSaveInGatewayA("read-path-drift");
    // Simulates a Bun upgrade between the save and this later boot: a NEW directory the runtime now
    // says it needs, which the create step (always `resolveRuntimeById("bun")` internally, not
    // injectable there) could never have used. `assertConcreteManifestMatches` would refuse this
    // under the REJECTED design (signing the concrete manifest's `filesystem.read`, which would
    // freeze it at whatever gateway A's create step happened to compute) because the freshly
    // rebuilt manifest's read set would then be compared against that frozen, now-stale one and
    // differ by exactly this directory. Under the SHIPPED design `filesystem.read` was never part
    // of what got signed (`toolgen-portable-manifest.ts`'s `toPortableManifest`), so this has no
    // way to break anything -- which is exactly what this test proves by actually spawning and
    // getting a real answer back.
    const extraDir = mkdtempSync(join(tmpdir(), "nimbus-toolgen-bun-upgrade-"));
    const changedReadPaths = (): readonly string[] => [
      ...resolveRuntimeById("bun").requiredReadPaths(),
      extraDir,
    ];

    let gwB: GatewayHandle | undefined;
    let handleB: GeneratedToolHandle | undefined;
    try {
      gwB = await bootGateway(fixture.dbPath, fixture.vaultStore);
      await reconcileSavedTools({
        db: gwB.db,
        configDir: fixture.configDir,
        vault: gwB.vault,
        logger: fakeLogger(),
        ...CAPABILITY_ON,
      });

      await loadSavedToolsIntoRegistry(
        {
          db: gwB.db,
          configDir: fixture.configDir,
          vault: gwB.vault,
          runtime: { requiredReadPaths: changedReadPaths },
          ...CAPABILITY_ON,
        },
        gwB.registry,
      );
      const envelope = gwB.registry.savedTools().find((t) => t.toolId === fixture.toolId);
      expect(envelope).toBeDefined();
      // The DIFFERENCE actually reached the rebuilt manifest -- otherwise this test could pass for
      // the wrong reason (a `changedReadPaths` that was never actually consulted).
      expect(envelope?.artifact.manifest.permissions.filesystem.read).toContain(extraDir);

      const row = getSavedTool(gwB.db, fixture.toolId);
      const pubkeyB64 = await gwB.vault.get(TOOLGEN_SIGNING_PUBKEY);
      if (row === null || pubkeyB64 === null) throw new Error("unreachable");

      handleB = await spawnSavedTool(
        fixture.toolId,
        buildSavedSpawnDeps(
          gwB,
          fixture.configDir,
          pubkeyB64,
          { approvedAt: row.approvedAt },
          changedReadPaths,
          () => {},
        ),
      );

      const result = await handleB.call({});
      expect(result).toEqual(STUB_PAYLOAD);
      expect(scene.hits).toBe(1);
    } finally {
      await handleB?.close();
      gwB?.db.close();
      rmDirWithRetry(extraDir);
      rmDirWithRetry(fixture.configDir);
    }
  }, 30_000);
});

describe("the saved script never carries a network grant", () => {
  test("the reconstructed manifest's permissions.network is empty after a full save/load round trip", async () => {
    const fixture = await createAndSaveInGatewayA("network-grant");
    let gwB: GatewayHandle | undefined;
    try {
      gwB = await bootGateway(fixture.dbPath, fixture.vaultStore);
      await reconcileSavedTools({
        db: gwB.db,
        configDir: fixture.configDir,
        vault: gwB.vault,
        logger: fakeLogger(),
        ...CAPABILITY_ON,
      });
      await loadSavedToolsIntoRegistry(
        {
          db: gwB.db,
          configDir: fixture.configDir,
          vault: gwB.vault,
          runtime: resolveRuntimeById("bun"),
          ...CAPABILITY_ON,
        },
        gwB.registry,
      );

      const envelope = gwB.registry.savedTools().find((t) => t.toolId === fixture.toolId);
      expect(envelope).toBeDefined();
      // Rebuilt fresh from code in gateway B (`buildGeneratedManifest`), never read back from disk
      // as `permissions` -- I39's "empty by construction" guarantee surviving a full
      // save/reconcile/load round trip, not merely holding at create time.
      expect(envelope?.artifact.manifest.permissions.network).toEqual([]);
      expect(envelope?.artifact.manifest.permissions.filesystem.write).toEqual([]);
    } finally {
      gwB?.db.close();
      rmDirWithRetry(fixture.configDir);
    }
  }, 30_000);
});
