import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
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
import { canonicalArtifactBytes } from "./toolgen-artifact.ts";
import { reconcileSavedTools } from "./toolgen-boot-reconcile.ts";
import { signArtifact } from "./toolgen-keypair.ts";
import { getSavedTool } from "./toolgen-saved-repo.ts";
import { savedToolDir, writeSavedTool } from "./toolgen-saved-store.ts";
import { emitToolScript } from "./toolgen-stub.ts";

describe("reconcileSavedTools — orphan sweep", () => {
  test("ORPHAN: a validly-signed saved/ directory with NO row is SWEPT, not adopted", async () => {
    const db = migratedDb();
    const configDir = tmpConfigDir();
    const vault = new FakeVault();
    // A genuinely, validly signed artifact -- proves the sweep is driven by the missing ROW, never
    // by a failed verification. A softened version of this test (an invalid signature) would pass
    // for the wrong reason.
    const art = artifact("orphan");
    const canonicalJson = canonicalArtifactBytes(art);
    const { sigB64 } = await signArtifact(vault, canonicalJson);
    const script = emitToolScript(art);
    await writeSavedTool(configDir, "orphan", { canonicalJson, sigB64, script });
    expect(existsSync(savedToolDir(configDir, "orphan"))).toBe(true);

    const r = await reconcileSavedTools(deps(db, configDir, vault));
    expect(r.sweptOrphans).toBe(1);
    expect(existsSync(savedToolDir(configDir, "orphan"))).toBe(false);
    expect(getSavedTool(db, "orphan")).toBeNull();
  });

  test("a directory WITH a row is never swept, even when its row is disabled", async () => {
    const db = migratedDb();
    const configDir = tmpConfigDir();
    const vault = new FakeVault();
    await createSavedTool(db, configDir, vault, "t1");
    writeFileSync(join(savedToolDir(configDir, "t1"), "artifact.json"), "tampered");

    const r = await reconcileSavedTools(deps(db, configDir, vault));
    expect(r.sweptOrphans).toBe(0);
    expect(existsSync(savedToolDir(configDir, "t1"))).toBe(true);
    expect(getSavedTool(db, "t1")).not.toBeNull();
  });

  test("a healthy row and an orphan coexist — only the orphan is swept", async () => {
    const db = migratedDb();
    const configDir = tmpConfigDir();
    const vault = new FakeVault();
    await createSavedTool(db, configDir, vault, "t1");
    const orphanArtifact = artifact("orphan2");
    const orphanCanonical = canonicalArtifactBytes(orphanArtifact);
    const { sigB64: orphanSig } = await signArtifact(vault, orphanCanonical);
    await writeSavedTool(configDir, "orphan2", {
      canonicalJson: orphanCanonical,
      sigB64: orphanSig,
      script: emitToolScript(orphanArtifact),
    });

    const r = await reconcileSavedTools(deps(db, configDir, vault));
    expect(r).toEqual({ verified: 1, disabled: 0, sweptOrphans: 1, skipped: false });
    expect(existsSync(savedToolDir(configDir, "t1"))).toBe(true);
    expect(existsSync(savedToolDir(configDir, "orphan2"))).toBe(false);
  });

  // `listSavedToolDirs` filters to DIRECTORIES but does not validate their NAMES, so a copied or
  // renamed directory (`t1.bak`) reaches `removeSavedTool`, whose `assertSafeToolId` regex
  // (`^[A-Za-z0-9_-]{1,64}$`) rejects the dot and throws. Unhandled, that throw escaped the loop
  // AND `reconcileSavedTools` itself: `reconcileSavedToolsOrWarn` caught it so boot survived, but
  // every remaining orphan was left on disk and the same directory blocked the sweep again on
  // EVERY subsequent boot. Reverting the per-directory try/catch reproduces it -- this call
  // rejects outright, whichever order `readdir` happens to return the two directories in.
  test("an unsafely-named directory does not strand the REST of the orphan sweep", async () => {
    const db = migratedDb();
    const configDir = tmpConfigDir();
    const vault = new FakeVault();
    // A genuine orphan that must still be swept...
    const orphanArtifact = artifact("orphan3");
    const orphanCanonical = canonicalArtifactBytes(orphanArtifact);
    const { sigB64: orphanSig } = await signArtifact(vault, orphanCanonical);
    await writeSavedTool(configDir, "orphan3", {
      canonicalJson: orphanCanonical,
      sigB64: orphanSig,
      script: emitToolScript(orphanArtifact),
    });
    // ...alongside a directory whose name `savedToolDir` refuses. Created with a raw `mkdir`
    // precisely because every production writer would have refused this name too.
    const badDir = join(configDir, "toolgen", "saved", "t1.bak");
    mkdirSync(badDir, { recursive: true });

    const { logger, warnCalls } = fakeLogger();
    const r = await reconcileSavedTools({
      db,
      configDir,
      vault,
      logger,
      ...enabledCapability(),
    });

    // The unsafe directory is NOT counted as swept -- it is still on disk, and a count including
    // it would report a cleanup that never happened.
    expect(r).toEqual({ verified: 0, disabled: 0, sweptOrphans: 1, skipped: false });
    expect(existsSync(savedToolDir(configDir, "orphan3"))).toBe(false);
    expect(existsSync(badDir)).toBe(true);

    expect(warnCalls).toHaveLength(1);
    const [meta, message] = warnCalls[0] as [{ err: unknown; dir: string }, string];
    expect(meta.dir).toBe("t1.bak");
    expect(message).toContain("t1.bak");
  });
});

describe("reconcileSavedTools spawns nothing", () => {
  test("no child process is spawned via Bun.spawn during a reconcile pass", async () => {
    const db = migratedDb();
    const configDir = tmpConfigDir();
    const vault = new FakeVault();
    await createSavedTool(db, configDir, vault, "t1");
    // A validly-signed orphan too, so BOTH passes (row verify + orphan sweep) run over real work.
    const orphanArtifact = artifact("orphan");
    const orphanCanonical = canonicalArtifactBytes(orphanArtifact);
    const { sigB64: orphanSig } = await signArtifact(vault, orphanCanonical);
    await writeSavedTool(configDir, "orphan", {
      canonicalJson: orphanCanonical,
      sigB64: orphanSig,
      script: emitToolScript(orphanArtifact),
    });

    // Monkeypatch the REAL, global spawn channel every generated-tool spawn in this codebase
    // actually uses (`toolgen-client.ts` calls `Bun.spawn` directly) -- not a deps-injected fake
    // nobody in production would call, which would prove nothing but that our own mock was never
    // invoked. If reconciliation ever grew a spawn call through ANY path, this would catch it.
    const originalSpawn = Bun.spawn;
    let spawnCalls = 0;
    // biome-ignore lint/suspicious/noExplicitAny: monkeypatching a global for a test-only spy
    (Bun as any).spawn = (...args: unknown[]) => {
      spawnCalls++;
      // biome-ignore lint/suspicious/noExplicitAny: forwarding to the real implementation
      return (originalSpawn as any)(...args);
    };
    try {
      await reconcileSavedTools(deps(db, configDir, vault));
    } finally {
      Bun.spawn = originalSpawn;
    }

    expect(spawnCalls).toBe(0);
  });
});
