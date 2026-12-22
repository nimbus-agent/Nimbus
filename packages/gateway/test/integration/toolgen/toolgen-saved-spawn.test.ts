import { describe, expect, test } from "bun:test";
import { resolve } from "node:path";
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
  STUB_HOST,
  STUB_PAYLOAD,
  setupToolgenSavedSpawnTests,
} from "./toolgen-saved-spawn.test-helpers.ts";

/**
 * The end-to-end proof that PR 3's persistence design actually works: a tool is created and saved
 * by ONE gateway process, then a SECOND, wholly independent gateway process -- its own `Database`
 * connection, its own `ToolgenRegistry`, its own `ToolgenBroker`, its own `SandboxRunner` -- boots
 * against the same `configDir`/database file, reconciles, loads the saved tool, spawns it and gets
 * a real answer back. Nothing from the first process is reused: the only things gateway B shares
 * with gateway A are the three things a REAL gateway restart shares -- the `saved/<toolId>` files on
 * disk, the `generated_tool` database row, and the Vault (represented here by a backing `Map` two
 * separate `NimbusVault` closures read/write, standing in for the OS keychain, which does not
 * belong to any one gateway process either).
 *
 * This is the test an earlier, rejected design would have failed on an OS the way no unit test with
 * injected fakes ever could: that design would have signed the CONCRETE manifest -- including
 * `filesystem.read`'s machine-derived, ephemeral-script-dir-and-bun-install-path entries -- so a
 * tool saved on one machine (or even the same machine after a Bun upgrade moved the interpreter)
 * would fail `assertConcreteManifestMatches` at load time with a real access-denial-shaped refusal,
 * not a fake one. The shipped design instead drops `filesystem.read` from what is signed
 * (`toolgen-portable-manifest.ts`) and rebuilds it fresh from code on every load/spawn, which is
 * exactly the property `REGRESSION: a changed runtime read path` below exercises directly.
 *
 * Deviations from real production wiring, stated precisely (same discipline as
 * `toolgen-draft-e2e.test.ts`, which this file's harness is closely modelled on):
 *
 * - `resolveHost`/`doFetch` redirect the one approved host to a local stub `Bun.serve` server
 *   instead of the real internet -- the same seam `toolgen-broker.test.ts` and the draft e2e suite
 *   use. Every other check in `ToolgenBroker.handleFetch` (scheme, approved-host match, address
 *   validation, credential attachment, the egress ledger append) runs for real.
 * - `requestApproval`/`bindCredentials`/`revokeCredentials` are test-authored stand-ins for the
 *   owner-approval broker and the Vault-backed credential writer -- this suite never asks for a
 *   credentialed host, so there is nothing for the credential ones to do either way.
 * - The Windows sandbox-helper path override below is copied from `toolgen-network-denied.test.ts`
 *   for the identical reason: under `bun test`, `process.execPath` is the installed
 *   `~/.bun/bin/bun.exe`, not this repo's own `src-native` build, and the sandbox runner probes at
 *   construction, so the override must be set before the FIRST `createSandboxRunner()` call.
 *
 * **Known environment gap (do not "fix" by skipping):** on a fresh worktree with no
 * `nimbus-sandbox-helper.exe` built (a git-ignored artifact), every test in this file that actually
 * spawns a child (all but the network-grant check) fails the same way the three pre-existing
 * toolgen integration tests in this repository do on a fresh checkout -- not a platform skip, a
 * missing local build prerequisite. Building `packages/gateway/src-native/sandbox-helper-win32`
 * (Windows) or the Linux/macOS sandbox helper equivalent makes it runnable. This file does not
 * `skipIf` any platform: a skip here would prove nothing about whether a saved tool can actually be
 * spawned by a process that never created it, which is the one thing no unit test can substitute
 * for.
 */

const WIN_HELPER =
  process.env["NIMBUS_SANDBOX_HELPER_PATH"] ??
  resolve(import.meta.dir, "../../../src-native/sandbox-helper-win32/nimbus-sandbox-helper.exe");
if (process.platform === "win32" && process.env["NIMBUS_SANDBOX_HELPER_PATH"] === undefined) {
  process.env["NIMBUS_SANDBOX_HELPER_PATH"] = WIN_HELPER;
}

const scene = setupToolgenSavedSpawnTests();
const { bootGateway, createAndSaveInGatewayA } = scene;

describe("a saved tool spawns and answers in a gateway that never saw its create", () => {
  test("create+save in gateway A, then boot+reconcile+load+spawn in gateway B", async () => {
    scene.hits = 0;
    scene.dialed = "";
    const fixture = await createAndSaveInGatewayA("happy");
    let gwB: GatewayHandle | undefined;
    let handleB: GeneratedToolHandle | undefined;

    try {
      // ---- Gateway B: boots fresh against the same disk state, never touching gateway A's
      // in-memory objects. ----
      gwB = await bootGateway(fixture.dbPath, fixture.vaultStore);

      const reconcileResult = await reconcileSavedTools({
        db: gwB.db,
        configDir: fixture.configDir,
        vault: gwB.vault,
        logger: fakeLogger(),
        ...CAPABILITY_ON,
      });
      expect(reconcileResult).toEqual({
        verified: 1,
        disabled: 0,
        sweptOrphans: 0,
        skipped: false,
      });

      // A BRAND NEW `ToolgenRegistry` populated purely from the signed files on disk and the
      // `generated_tool` row -- `createGeneratedTool`/`saveGeneratedTool` never touched this object.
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
      expect(gwB.registry.savedTools().map((t) => t.toolId)).toContain(fixture.toolId);

      const row = getSavedTool(gwB.db, fixture.toolId);
      expect(row).not.toBeNull();
      const pubkeyB64 = await gwB.vault.get(TOOLGEN_SIGNING_PUBKEY);
      expect(pubkeyB64).not.toBeNull();
      if (row === null || pubkeyB64 === null) throw new Error("unreachable");

      scene.dialed = "";
      handleB = await spawnSavedTool(
        fixture.toolId,
        buildSavedSpawnDeps(
          gwB,
          fixture.configDir,
          pubkeyB64,
          { approvedAt: row.approvedAt },
          () => resolveRuntimeById("bun").requiredReadPaths(),
          () => {},
        ),
      );

      // The call travels: test -> gateway B's sandboxed child -> `nimbusFetch` -> stdio ->
      // `wireToolProtocol` -> gateway B's OWN `ToolgenBroker` -> the stub server -> back the same
      // way. Nothing in this chain is gateway A's.
      const result = await handleB.call({});
      expect(result).toEqual(STUB_PAYLOAD);
      expect(scene.hits).toBe(1);
      expect(scene.dialed).toBe(`https://${STUB_HOST}/`);
    } finally {
      await handleB?.close();
      gwB?.db.close();
      rmDirWithRetry(fixture.configDir);
    }
  }, 30_000);
});
