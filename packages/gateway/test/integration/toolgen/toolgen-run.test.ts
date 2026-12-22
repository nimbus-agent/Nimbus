/**
 * `invokeSavedTool` (`toolgen-invoke-gate.ts`, Tasks 1-3) against REAL SQLite, REAL Ed25519
 * signing/verification and a REAL confined spawn -- the harness is `toolgen-saved-spawn.test.ts`'s,
 * reused rather than reinvented (its own docstring explains why a second signing/Vault/migration
 * harness is how the two drift).
 *
 * Two things this file proves that no unit test can:
 *
 * 1. The happy path's audit row survives a REAL `appendAuditEntry` against a fully migrated
 *    `audit_log`, including the BLAKE3 hash chain accepting it -- unit tests assert the row against
 *    an injected sink, never the real table.
 *
 * 2. A REAL tampered-artifact signature failure throws `ToolgenError(ERR_TOOLGEN_SIGNATURE_INVALID)`
 *    from `spawnSavedTool`, and `invokeSavedTool` maps THAT real throw to `refused` with that code.
 *    Tamper refusal is already covered at two lower layers -- `toolgen-saved-store.test.ts`'s "a
 *    tampered artifact.json is refused" and `toolgen-saved-spawn.test.ts` -- and Task 1 separately
 *    unit-tests that a `ToolgenError` thrown by a STUBBED `spawn` maps to `refused` rather than
 *    `failed`. What none of those prove is the JOIN between the two: that a real signature failure
 *    actually throws the `ToolgenError` shape the mapping assumes, rather than some other error the
 *    gate would misclassify as `failed`. That is the [[fakes-cant-catch-contract-mismatch]] shape --
 *    a fake on either side alone cannot catch a mismatch between what one side throws and what the
 *    other expects.
 *
 * The tamper happens AFTER the tool is already loaded into the registry (not before, and not by
 * skipping reconcile) -- deliberately, so the registry lookup inside `invokeSavedTool` succeeds and
 * the signature check that actually fires is `spawnSavedTool`'s own THIRD verification point
 * ("immediately before every spawn", I40), not the boot-time one. Tampering before load would make
 * `loadSavedToolsIntoRegistry` skip the tool entirely, and `invokeSavedTool` would then refuse with
 * `ERR_TOOLGEN_NOT_SAVED` from its own registry-lookup check -- a real refusal, but the wrong one,
 * and not the join this test exists to prove.
 */
import type { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { verifyAuditChain } from "../../../src/db/audit-verify.ts";
import { resolveRuntimeById } from "../../../src/exec/exec-runtimes.ts";
import type { LocalIndex } from "../../../src/index/local-index.ts";
import { reconcileSavedTools } from "../../../src/toolgen/toolgen-boot-reconcile.ts";
import type { GeneratedToolHandle } from "../../../src/toolgen/toolgen-client.ts";
import { createDraftToolClosure } from "../../../src/toolgen/toolgen-draft.ts";
import { createGeneratedTool } from "../../../src/toolgen/toolgen-gate.ts";
import { invokeSavedTool } from "../../../src/toolgen/toolgen-invoke-gate.ts";
import { saveGeneratedTool } from "../../../src/toolgen/toolgen-save-gate.ts";
import { loadSavedToolsIntoRegistry } from "../../../src/toolgen/toolgen-saved-spawn.ts";
import { savedToolDir } from "../../../src/toolgen/toolgen-saved-store.ts";
import {
  CLI_TOOLGEN_SESSION_ID,
  type CreateGeneratedToolRequest,
} from "../../../src/toolgen/toolgen-types.ts";
import { rmDirWithRetry } from "../../helpers/rm-dir-with-retry.ts";
import {
  buildCreateGateDeps,
  buildInvokeDeps,
  buildSaveDeps,
  CAPABILITY_ON,
  fakeGenerate,
  type GatewayHandle,
  STUB_HOST,
  STUB_PAYLOAD,
  setupToolgenRunTests,
} from "./toolgen-run.test-helpers.ts";

// Same override, same reason as `toolgen-saved-spawn.test.ts`: the sandbox runner probes at
// construction, under `bun test`, before this repo's own `src-native` build is on PATH.
const WIN_HELPER =
  process.env["NIMBUS_SANDBOX_HELPER_PATH"] ??
  resolve(import.meta.dir, "../../../src-native/sandbox-helper-win32/nimbus-sandbox-helper.exe");
if (process.platform === "win32" && process.env["NIMBUS_SANDBOX_HELPER_PATH"] === undefined) {
  process.env["NIMBUS_SANDBOX_HELPER_PATH"] = WIN_HELPER;
}

const { bootGateway } = setupToolgenRunTests();

function fakeLogger(): { warn: (...a: unknown[]) => void; info: (...a: unknown[]) => void } {
  return { warn: () => {}, info: () => {} };
}

interface SavedFixture {
  readonly configDir: string;
  readonly dbPath: string;
  readonly vaultStore: Map<string, string>;
  readonly toolId: string;
}

/** Create+save in "gateway A", full shutdown, matching `toolgen-saved-spawn.test.ts`'s identical
 * helper -- see this file's own docstring for the reuse rationale. */
async function createAndSaveInGatewayA(dirTag: string): Promise<SavedFixture> {
  const configDir = mkdtempSync(join(tmpdir(), `nimbus-toolgen-run-e2e-${dirTag}-`));
  const dbPath = join(configDir, "nimbus.db");
  const vaultStore = new Map<string, string>();
  const gw = await bootGateway(dbPath, vaultStore);
  let handle: GeneratedToolHandle | undefined;
  try {
    const draftTool = createDraftToolClosure({
      generate: fakeGenerate,
      hasDraftRoute: async () => true,
      findEndpoints: async () => [],
    });
    const req: CreateGeneratedToolRequest = {
      sessionId: "session-a",
      description: "fetch a JSON payload from the example API",
      hosts: [STUB_HOST],
    };
    const createOutcome = await createGeneratedTool(
      req,
      buildCreateGateDeps(gw, configDir, draftTool, (h) => {
        handle = h;
      }),
    );
    if (createOutcome.status !== "registered") {
      throw new Error(`expected "registered", got ${JSON.stringify(createOutcome)}`);
    }
    const { toolId } = createOutcome;

    const saveOutcome = await saveGeneratedTool({ toolId }, buildSaveDeps(gw, configDir));
    if (saveOutcome.status !== "saved") {
      throw new Error(`expected "saved", got ${JSON.stringify(saveOutcome)}`);
    }

    return { configDir, dbPath, vaultStore, toolId };
  } finally {
    await handle?.close();
    await gw.registry.revokeAll();
    gw.db.close();
  }
}

/** Verifies the whole `audit_log` chain from genesis, over the raw test DB -- the same "thin
 * `LocalIndex` view (only `rawDb` is read)" cast `share-create-denied.integration.test.ts` uses. */
function chainOk(db: Database): boolean {
  return verifyAuditChain({ rawDb: db } as unknown as LocalIndex, { fromId: 0 }).ok;
}

describe("invokeSavedTool against a real gateway B: happy path", () => {
  test("save in gateway A, invoke in gateway B: real result AND exactly one real tool.invoke audit row", async () => {
    const fixture = await createAndSaveInGatewayA("happy");
    let gwB: GatewayHandle | undefined;
    try {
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

      // `audit_log` already carries gateway A's own `tool.generate`/`tool.save` rows (the same db
      // FILE is reopened, exactly as a real restart would reopen it) -- so what this test proves
      // is that no `tool.invoke` row exists YET, not that the table is empty.
      const before = gwB.db
        .query("SELECT COUNT(*) as n FROM audit_log WHERE action_type = 'tool.invoke'")
        .get() as { n: number };
      expect(before.n).toBe(0);

      const outcome = await invokeSavedTool(
        { toolId: fixture.toolId, input: {}, sessionId: CLI_TOOLGEN_SESSION_ID },
        buildInvokeDeps(gwB, fixture.configDir),
      );
      expect(outcome.status).toBe("executed");
      if (outcome.status === "executed") {
        expect(outcome.result).toEqual(STUB_PAYLOAD);
      }
      // `invokeSavedTool` closes its own handle internally in a `finally` -- nothing here holds
      // a live process to close.

      // Real INSERT against the real, migrated audit_log -- proving the row survives
      // `appendAuditEntry`, not an injected sink. Scoped to `tool.invoke`: the table also holds
      // gateway A's own `tool.generate`/`tool.save` rows from the fixture setup above.
      const rows = gwB.db
        .query(
          "SELECT action_type, hitl_status, session_id, action_json FROM audit_log WHERE action_type = 'tool.invoke'",
        )
        .all() as Array<{
        action_type: string;
        hitl_status: string;
        session_id: string | null;
        action_json: string;
      }>;
      expect(rows).toHaveLength(1);
      expect(rows[0]?.action_type).toBe("tool.invoke");
      expect(rows[0]?.hitl_status).toBe("not_required");
      expect(rows[0]?.session_id).toBe(CLI_TOOLGEN_SESSION_ID);
      const parsed = JSON.parse(rows[0]?.action_json ?? "{}") as Record<string, unknown>;
      expect(parsed["outcome"]).toBe("executed");
      expect(parsed["toolId"]).toBe(fixture.toolId);

      // The BLAKE3 chain accepts the appended row -- not merely that an INSERT succeeded.
      expect(chainOk(gwB.db)).toBe(true);
    } finally {
      gwB?.db.close();
      rmDirWithRetry(fixture.configDir);
    }
  }, 30_000);
});

describe("invokeSavedTool against a real gateway B: tampered artifact", () => {
  test("a REAL post-load signature failure is refused with ERR_TOOLGEN_SIGNATURE_INVALID, not misclassified as failed", async () => {
    const fixture = await createAndSaveInGatewayA("tampered");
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
      // Loaded clean BEFORE the tamper -- the registry lookup inside `invokeSavedTool` must
      // succeed, so the refusal that fires is `spawnSavedTool`'s own real, third verification
      // point, not `invokeSavedTool`'s earlier `ERR_TOOLGEN_NOT_SAVED` registry-miss check.
      expect(gwB.registry.savedTools().map((t) => t.toolId)).toContain(fixture.toolId);

      const artifactPath = join(savedToolDir(fixture.configDir, fixture.toolId), "artifact.json");
      const original = readFileSync(artifactPath, "utf8");
      writeFileSync(artifactPath, `${original} `);

      const outcome = await invokeSavedTool(
        { toolId: fixture.toolId, input: {}, sessionId: CLI_TOOLGEN_SESSION_ID },
        buildInvokeDeps(gwB, fixture.configDir),
      );
      // The code, not merely the status: a gate that started refusing for an unrelated reason
      // would still pass an assertion that checked `status === "refused"` alone.
      expect(outcome.status).toBe("refused");
      if (outcome.status === "refused") {
        expect(outcome.code).toBe("ERR_TOOLGEN_SIGNATURE_INVALID");
      }

      // The refusal's own audit row -- distinguishing THIS join from `failed`, which is what a
      // misclassified real signature error would have written instead. Scoped to `tool.invoke`:
      // the table also holds gateway A's own `tool.generate`/`tool.save` rows.
      const rows = gwB.db
        .query("SELECT action_type, action_json FROM audit_log WHERE action_type = 'tool.invoke'")
        .all() as Array<{
        action_type: string;
        action_json: string;
      }>;
      expect(rows).toHaveLength(1);
      const parsed = JSON.parse(rows[0]?.action_json ?? "{}") as Record<string, unknown>;
      expect(parsed["outcome"]).toBe("refused");
      expect(parsed["code"]).toBe("ERR_TOOLGEN_SIGNATURE_INVALID");
    } finally {
      gwB?.db.close();
      rmDirWithRetry(fixture.configDir);
    }
  }, 30_000);
});
