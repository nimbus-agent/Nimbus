import { describe, expect, test } from "bun:test";
import { existsSync, writeFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import { join } from "node:path";
import {
  artifact,
  createSavedTool,
  deps,
  enabledCapability,
  FakeVault,
  fakeLogger,
  migratedDb,
  tmpConfigDir,
} from "./testing/toolgen-boot-reconcile.test-helpers.ts";
import { canonicalArtifactBytes, digestOfCanonicalBytes } from "./toolgen-artifact.ts";
import { reconcileSavedTools, reconcileSavedToolsOrWarn } from "./toolgen-boot-reconcile.ts";
import {
  ensureToolgenKeypair,
  signArtifact,
  TOOLGEN_SIGNING_PRIVKEY,
  TOOLGEN_SIGNING_PUBKEY,
} from "./toolgen-keypair.ts";
import { getSavedTool, insertSavedTool, setSavedToolDisabled } from "./toolgen-saved-repo.ts";
import { savedToolDir, writeSavedTool } from "./toolgen-saved-store.ts";
import { emitToolScript } from "./toolgen-stub.ts";

describe("reconcileSavedTools — row pass", () => {
  test("a healthy saved tool verifies and stays enabled", async () => {
    const db = migratedDb();
    const configDir = tmpConfigDir();
    const vault = new FakeVault();
    await createSavedTool(db, configDir, vault, "t1");

    const r = await reconcileSavedTools(deps(db, configDir, vault));
    expect(r).toEqual({ verified: 1, disabled: 0, sweptOrphans: 0, skipped: false });
    expect(getSavedTool(db, "t1")?.disabledReason).toBeNull();
  });

  test("a tampered artifact is disabled with signature_mismatch", async () => {
    const db = migratedDb();
    const configDir = tmpConfigDir();
    const vault = new FakeVault();
    await createSavedTool(db, configDir, vault, "t1");
    // Corrupt the exact bytes that were signed — the signature no longer verifies over them.
    writeFileSync(join(savedToolDir(configDir, "t1"), "artifact.json"), "not the signed bytes");

    const r = await reconcileSavedTools(deps(db, configDir, vault));
    expect(r).toEqual({ verified: 0, disabled: 1, sweptOrphans: 0, skipped: false });
    expect(getSavedTool(db, "t1")?.disabledReason).toBe("signature_mismatch");
  });

  test("a rotated Vault keypair reports pubkey_rotated, NOT signature_mismatch", async () => {
    const db = migratedDb();
    const configDir = tmpConfigDir();
    const vault = new FakeVault();
    await createSavedTool(db, configDir, vault, "t1");
    // The artifact and signature on disk are untouched and internally consistent — only the
    // VAULT's current key changes, exactly like an owner resetting their OS keychain.
    await vault.delete(TOOLGEN_SIGNING_PRIVKEY);
    await vault.delete(TOOLGEN_SIGNING_PUBKEY);
    await ensureToolgenKeypair(vault);

    const r = await reconcileSavedTools(deps(db, configDir, vault));
    expect(r).toEqual({ verified: 0, disabled: 1, sweptOrphans: 0, skipped: false });
    expect(getSavedTool(db, "t1")?.disabledReason).toBe("pubkey_rotated");
  });

  test("distinguishes pubkey_rotated from signature_mismatch — a genuinely tampered artifact under a rotated key still reports signature_mismatch", async () => {
    const db = migratedDb();
    const configDir = tmpConfigDir();
    const vault = new FakeVault();
    await createSavedTool(db, configDir, vault, "t1");
    await vault.delete(TOOLGEN_SIGNING_PRIVKEY);
    await vault.delete(TOOLGEN_SIGNING_PUBKEY);
    await ensureToolgenKeypair(vault);
    // On TOP of the rotation, also tamper the row's OWN stored pubkey so it now matches the
    // Vault's current one -- this is the one case the `pubkey_rotated` heuristic cannot cover, and
    // it is correct that it reports `signature_mismatch`: the two keys no longer differ, so from
    // this function's point of view nothing explains the failed verify except tamper.
    const currentPub = await vault.get(TOOLGEN_SIGNING_PUBKEY);
    db.exec(`UPDATE generated_tool SET pubkey = '${currentPub}' WHERE tool_id = 't1'`);

    const r = await reconcileSavedTools(deps(db, configDir, vault));
    expect(r.disabled).toBe(1);
    expect(getSavedTool(db, "t1")?.disabledReason).toBe("signature_mismatch");
  });

  test("a missing artifact.json disables with artifact_missing", async () => {
    const db = migratedDb();
    const configDir = tmpConfigDir();
    const vault = new FakeVault();
    await createSavedTool(db, configDir, vault, "t1");
    await rm(join(savedToolDir(configDir, "t1"), "artifact.json"));

    const r = await reconcileSavedTools(deps(db, configDir, vault));
    expect(r).toEqual({ verified: 0, disabled: 1, sweptOrphans: 0, skipped: false });
    expect(getSavedTool(db, "t1")?.disabledReason).toBe("artifact_missing");
  });

  test("the row's cached digest is REPAIRED when disk disagrees but verifies", async () => {
    const db = migratedDb();
    const configDir = tmpConfigDir();
    const vault = new FakeVault();
    await createSavedTool(db, configDir, vault, "t1");
    db.exec("UPDATE generated_tool SET artifact_digest = 'stale' WHERE tool_id = 't1'");

    const r = await reconcileSavedTools(deps(db, configDir, vault));
    expect(r).toEqual({ verified: 1, disabled: 0, sweptOrphans: 0, skipped: false });
    const row = getSavedTool(db, "t1");
    expect(row?.artifactDigest).not.toBe("stale");
    expect(row?.disabledReason).toBeNull();
  });

  test("a previously-disabled tool is RE-ENABLED once its artifact verifies again", async () => {
    const db = migratedDb();
    const configDir = tmpConfigDir();
    const vault = new FakeVault();
    await createSavedTool(db, configDir, vault, "t1");
    setSavedToolDisabled(db, "t1", "signature_mismatch");

    const r = await reconcileSavedTools(deps(db, configDir, vault));
    expect(r).toEqual({ verified: 1, disabled: 0, sweptOrphans: 0, skipped: false });
    expect(getSavedTool(db, "t1")?.disabledReason).toBeNull();
  });

  test("an absent Vault pubkey marks every row pubkey_unavailable, not signature_mismatch", async () => {
    const db = migratedDb();
    const configDir = tmpConfigDir();
    const vault = new FakeVault();
    await createSavedTool(db, configDir, vault, "t1");
    await vault.delete(TOOLGEN_SIGNING_PRIVKEY);
    await vault.delete(TOOLGEN_SIGNING_PUBKEY);

    const r = await reconcileSavedTools(deps(db, configDir, vault));
    expect(r).toEqual({ verified: 0, disabled: 1, sweptOrphans: 0, skipped: false });
    expect(getSavedTool(db, "t1")?.disabledReason).toBe("pubkey_unavailable");
  });

  test("does NOT mint a fresh keypair to perform its check — an absent Vault pubkey stays absent", async () => {
    const db = migratedDb();
    const configDir = tmpConfigDir();
    const vault = new FakeVault();
    await createSavedTool(db, configDir, vault, "t1");
    await vault.delete(TOOLGEN_SIGNING_PRIVKEY);
    await vault.delete(TOOLGEN_SIGNING_PUBKEY);

    await reconcileSavedTools(deps(db, configDir, vault));

    expect(await vault.get(TOOLGEN_SIGNING_PUBKEY)).toBeNull();
    expect(await vault.get(TOOLGEN_SIGNING_PRIVKEY)).toBeNull();
  });

  test("a missing artifact.sig disables with signature_missing, distinct from a mismatch", async () => {
    const db = migratedDb();
    const configDir = tmpConfigDir();
    const vault = new FakeVault();
    await createSavedTool(db, configDir, vault, "t1");
    await rm(join(savedToolDir(configDir, "t1"), "artifact.sig"));

    const r = await reconcileSavedTools(deps(db, configDir, vault));
    expect(r).toEqual({ verified: 0, disabled: 1, sweptOrphans: 0, skipped: false });
    expect(getSavedTool(db, "t1")?.disabledReason).toBe("signature_missing");
  });

  test("a validly-signed but unparseable artifact disables with schema_invalid — not tamper, wrong shape", async () => {
    const db = migratedDb();
    const configDir = tmpConfigDir();
    const vault = new FakeVault();
    // Missing `body` entirely -- verifies fine (it is exactly what was signed) but does not parse
    // into `SavedArtifactFields`, the "verifies but wrong shape" case `readVerifiedSavedTool`
    // documents as distinct from tamper.
    const malformedJson = JSON.stringify({
      toolId: "t1",
      toolName: "generated_t1",
      description: "list open PRs",
      approvedHosts: ["api.example.com"],
      credentialHosts: [],
      inputSchema: { type: "object", properties: {} },
      manifest: {
        id: "toolgen.t1",
        version: "0.0.0",
        updateChannel: "stable",
        network: [],
        filesystemWrite: [],
      },
    });
    const { sigB64, pubkeyB64 } = await signArtifact(vault, malformedJson);
    await writeSavedTool(configDir, "t1", { canonicalJson: malformedJson, sigB64, script: "//" });
    insertSavedTool(db, {
      toolId: "t1",
      toolName: "generated_t1",
      description: "list open PRs",
      artifactJson: malformedJson,
      artifactDigest: digestOfCanonicalBytes(malformedJson),
      signature: sigB64,
      pubkey: pubkeyB64,
      approvedAt: 1,
      savedAt: 1,
      lastLoadedAt: null,
      disabledReason: null,
    });

    const r = await reconcileSavedTools(deps(db, configDir, vault));
    expect(r).toEqual({ verified: 0, disabled: 1, sweptOrphans: 0, skipped: false });
    expect(getSavedTool(db, "t1")?.disabledReason).toBe("schema_invalid");
  });

  test("one row's DB write throwing does not strand LATER rows or skip the orphan sweep", async () => {
    const db = migratedDb();
    const configDir = tmpConfigDir();
    const vault = new FakeVault();
    // "boom" sorts before "z2" under `listSavedTools`'s `ORDER BY tool_id`, so it is the row this
    // failure hits mid-loop, and "z2" is the LATER row that must still get processed.
    await createSavedTool(db, configDir, vault, "boom");
    await createSavedTool(db, configDir, vault, "z2");
    // A validly-signed orphan too, so pass 2 has real work to prove it still ran.
    const orphanArtifact = artifact("orphan");
    const orphanCanonical = canonicalArtifactBytes(orphanArtifact);
    const { sigB64: orphanSig } = await signArtifact(vault, orphanCanonical);
    await writeSavedTool(configDir, "orphan", {
      canonicalJson: orphanCanonical,
      sigB64: orphanSig,
      script: emitToolScript(orphanArtifact),
    });

    // Simulate the realistic transient failure (SQLITE_BUSY from a concurrent process, plausible
    // on Windows) for exactly ONE row's write, by shadowing this Database INSTANCE's `run` method
    // -- every other row's write goes through the real implementation untouched.
    const originalRun = db.run.bind(db);
    // biome-ignore lint/suspicious/noExplicitAny: instance-level monkeypatch of a native binding
    (db as any).run = (sql: string, params?: unknown[]) => {
      if (Array.isArray(params) && params.includes("boom")) {
        throw new Error("SQLITE_BUSY (simulated)");
      }
      return originalRun(sql, params as never);
    };

    const { logger, warnCalls } = fakeLogger();
    let r: Awaited<ReturnType<typeof reconcileSavedTools>>;
    try {
      r = await reconcileSavedTools({ db, configDir, vault, logger, ...enabledCapability() });
    } finally {
      db.run = originalRun;
    }

    // "boom" is neither verified nor disabled -- nothing was established about it this boot, so it
    // must NOT be counted as `disabled` (that would assert a verification outcome that never
    // happened). "z2" (the later row) and the orphan sweep both still ran.
    expect(r).toEqual({ verified: 1, disabled: 0, sweptOrphans: 1, skipped: false });
    expect(getSavedTool(db, "z2")?.disabledReason).toBeNull();
    expect(getSavedTool(db, "boom")).not.toBeNull(); // the row itself is untouched, not deleted
    expect(existsSync(savedToolDir(configDir, "orphan"))).toBe(false);

    expect(warnCalls).toHaveLength(1);
    const [meta, message] = warnCalls[0] as [{ err: unknown; toolId: string }, string];
    expect(meta.toolId).toBe("boom");
    expect(message).toContain("boom");
  });
});

describe("reconcileSavedToolsOrWarn", () => {
  test("a throwing db does not propagate — it warns instead", async () => {
    const db = migratedDb();
    const configDir = tmpConfigDir();
    const vault = new FakeVault();
    await createSavedTool(db, configDir, vault, "t1");
    db.close(); // any subsequent query against a closed db throws

    const { logger, warnCalls } = fakeLogger();
    await expect(
      reconcileSavedToolsOrWarn({ db, configDir, vault, logger, ...enabledCapability() }),
    ).resolves.toBeUndefined();

    expect(warnCalls).toHaveLength(1);
    const [meta, message] = warnCalls[0] as [{ err: unknown }, string];
    expect(meta.err).toBeDefined();
    expect(message).toMatch(/toolgen/i);
    expect(message).toMatch(/reconcile/i);
  });

  test("a clean pass logs nothing when there is nothing to warn or sweep", async () => {
    const db = migratedDb();
    const configDir = tmpConfigDir();
    const vault = new FakeVault();
    await createSavedTool(db, configDir, vault, "t1");
    const { logger, warnCalls, infoCalls } = fakeLogger();

    await reconcileSavedToolsOrWarn({ db, configDir, vault, logger, ...enabledCapability() });

    expect(warnCalls).toHaveLength(0);
    expect(infoCalls).toHaveLength(0);
  });
});

/**
 * The kill switch reaching the DURABLE half. `[tool_generation] enabled = false` and an org-policy
 * lock-off both reached creation (`toolgen-gate.ts`) and saving (`toolgen-save-gate.ts`) and
 * NEITHER reached this pass or `loadSavedToolsIntoRegistry` — so turning the capability off stopped
 * new tools appearing while every already-approved tool kept loading and stayed model-visible. For
 * this codebase's first standing approval, the disable path is the one that must not have a hole.
 *
 * All three states are covered, including the ABSENT accessor: fail-closed there is the posture
 * `assertSaveEnabled` and `media.understand` (I22) already take, and an `enforced ?? enabled`
 * default would be the exact bug those two exist to avoid.
 */
describe("reconcileSavedTools — the capability kill switch", () => {
  async function skipCase(over: {
    config: { enabled: boolean };
    enforced?: { capabilitiesDisabled: Set<string> } | undefined;
  }) {
    const db = migratedDb();
    const configDir = tmpConfigDir();
    const vault = new FakeVault();
    await createSavedTool(db, configDir, vault, "t1");
    // A row whose cached state says "broken" and an ORPHAN directory with no row: between them,
    // an enabled pass would write to the database AND delete a directory. A skipped pass must do
    // neither -- disabling is not revoking, and a destructive sweep is the last thing to run while
    // the capability is off.
    setSavedToolDisabled(db, "t1", "signature_mismatch");
    await createSavedTool(db, configDir, vault, "orphan");
    db.exec("DELETE FROM generated_tool WHERE tool_id = 'orphan'");
    const { logger } = fakeLogger();

    const r = await reconcileSavedTools({ db, configDir, vault, logger, ...over });

    expect(r).toEqual({ verified: 0, disabled: 0, sweptOrphans: 0, skipped: true });
    // Untouched: the stale reason was NOT cleared and the orphan was NOT swept.
    expect(getSavedTool(db, "t1")?.disabledReason).toBe("signature_mismatch");
    expect(existsSync(savedToolDir(configDir, "orphan"))).toBe(true);
  }

  test("config-disabled: the whole pass is skipped", async () => {
    await skipCase({
      config: { enabled: false },
      enforced: { capabilitiesDisabled: new Set<string>() },
    });
  });

  test("policy-disabled: the whole pass is skipped", async () => {
    await skipCase({
      config: { enabled: true },
      enforced: { capabilitiesDisabled: new Set(["tool_generation"]) },
    });
  });

  test("accessor-absent: fail-CLOSED, never defaulting to enabled", async () => {
    await skipCase({ config: { enabled: true } });
  });

  test("an unrelated capability being locked off does not disable this one", async () => {
    // The guard must read the capability NAME, not merely "the policy disables something".
    const db = migratedDb();
    const configDir = tmpConfigDir();
    const vault = new FakeVault();
    await createSavedTool(db, configDir, vault, "t1");
    const { logger } = fakeLogger();

    const r = await reconcileSavedTools({
      db,
      configDir,
      vault,
      logger,
      config: { enabled: true },
      enforced: { capabilitiesDisabled: new Set(["code_execution"]) },
    });

    expect(r).toEqual({ verified: 1, disabled: 0, sweptOrphans: 0, skipped: false });
  });
});
