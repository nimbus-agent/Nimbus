import type { Database } from "bun:sqlite";
import { afterEach, describe, expect, it } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { insertExtensionRow } from "../automation/extension-store.ts";
import {
  createAutoUpdateRuntime,
  currentQualityChange,
  QUALITY_READ_DEADLINE_MS,
  withUpdateAppliedHook,
} from "./auto-update-init.ts";
import type { AvailableUpdate, UpdatePlan } from "./auto-update-types.ts";
import { qualityUnreadable } from "./registry/version-evidence.ts";
import { upsertRunGrant } from "./run-grant-store.ts";
import { baseOpts, freshDb } from "./testing/auto-update-init.test-helpers.ts";
import { encodeBase64, generateEd25519Keypair, signManifest } from "./verify-signature.ts";
import { prevVersionDir } from "./version-store.ts";

/** Write a minimal valid manifest JSON to `dir/nimbus.extension.json` and insert a DB row. */
async function stageExtension(opts: {
  db: Database;
  dir: string;
  id: string;
  version?: string;
  publisherId?: string;
  pubkey?: Uint8Array;
  privkey?: Uint8Array;
  name?: string;
  enabled?: number;
  /** If set, write this raw string instead of valid JSON */
  rawManifestOverride?: string;
}): Promise<void> {
  const version = opts.version ?? "1.0.0";
  const enabled = opts.enabled ?? 1;

  let manifestContent: string;

  if (opts.rawManifestOverride !== undefined) {
    manifestContent = opts.rawManifestOverride;
  } else {
    const base: Record<string, unknown> = {
      id: opts.id,
      version,
    };
    if (opts.name !== undefined) {
      base["name"] = opts.name;
    }
    if (opts.publisherId !== undefined && opts.pubkey !== undefined) {
      base["publisher"] = { id: opts.publisherId, key: encodeBase64(opts.pubkey) };
    }
    if (opts.privkey !== undefined && opts.publisherId !== undefined && opts.pubkey !== undefined) {
      const withoutSig = {
        id: opts.id,
        version,
        permissions: {},
        publisher: { id: opts.publisherId, key: encodeBase64(opts.pubkey) },
      };
      const sig = await signManifest(withoutSig, opts.privkey);
      base["signature"] = sig;
      base["permissions"] = {};
    }

    manifestContent = JSON.stringify(base);
  }

  mkdirSync(opts.dir, { recursive: true });
  writeFileSync(join(opts.dir, "nimbus.extension.json"), manifestContent, "utf8");

  insertExtensionRow(opts.db, {
    id: opts.id,
    version,
    install_path: opts.dir,
    manifest_hash: "a".repeat(64),
    entry_hash: "b".repeat(64),
    enabled,
    installed_at: Date.now(),
    last_verified_at: Date.now(),
  });
}

// ---------------------------------------------------------------------------
// Describe: listInstalledRows branches (driven via deps.forcePoll / pollOnce)
// ---------------------------------------------------------------------------

describe("auto-update-init: listInstalledRows branches", () => {
  let tmpRoot: string;
  afterEach(() => {
    try {
      if (tmpRoot) rmSync(tmpRoot, { recursive: true, force: true });
    } catch {
      // best-effort
    }
  });

  it("line 56: skips extension rows whose install_path has no manifest file", async () => {
    // Arrange: extension row pointing to a directory with NO manifest.
    tmpRoot = mkdtempSync(join(tmpdir(), "nimbus-au-init-nomf-"));
    const db = freshDb();
    const extDir = join(tmpRoot, "no-manifest-ext");
    mkdirSync(extDir, { recursive: true }); // dir exists but no nimbus.extension.json

    insertExtensionRow(db, {
      id: "no.manifest.ext",
      version: "1.0.0",
      install_path: extDir,
      manifest_hash: "a".repeat(64),
      entry_hash: "b".repeat(64),
      enabled: 1,
      installed_at: Date.now(),
      last_verified_at: Date.now(),
    });

    const { deps } = createAutoUpdateRuntime(
      baseOpts(db, join(tmpRoot, "extensions"), join(tmpRoot, "data")),
    );

    // forcePoll calls pollOnce → listInstalledRows → mp === undefined → continue.
    await deps.forcePoll(); // should not throw

    // The row has no publisher anyway so cache stays empty — what matters is no crash.
    expect(deps.cache.list()).toHaveLength(0);
  });

  it("lines 67/68: manifest WITHOUT name/publisher/signature → those fields absent in InstalledRow", async () => {
    tmpRoot = mkdtempSync(join(tmpdir(), "nimbus-au-init-nofields-"));
    const db = freshDb();
    const extDir = join(tmpRoot, "bare-ext");
    // Write manifest with id+version only (no name, no publisher, no signature)
    await stageExtension({ db, dir: extDir, id: "bare.ext" });

    const { deps } = createAutoUpdateRuntime(
      baseOpts(db, join(tmpRoot, "extensions"), join(tmpRoot, "data")),
    );

    // pollOnce runs listInstalledRows; row has no publisher so daemon skips it,
    // but listInstalledRows still had to build the row with the conditional spreads.
    await deps.forcePoll();

    // The ext has no publisher so pollOnce skips it silently (no cache entry).
    expect(deps.cache.list()).toHaveLength(0);
  });

  it("a signed LOCAL-path install is never polled (no source registry), and no fetch is attempted", async () => {
    tmpRoot = mkdtempSync(join(tmpdir(), "nimbus-au-init-allfields-"));
    const db = freshDb();
    const { pubkey, privkey } = generateEd25519Keypair();
    const extDir = join(tmpRoot, "signed-ext");
    await stageExtension({
      db,
      dir: extDir,
      id: "signed.ext",
      publisherId: "test-pub",
      pubkey,
      privkey,
      name: "My Extension",
    });

    const { deps } = createAutoUpdateRuntime(
      baseOpts(db, join(tmpRoot, "extensions"), join(tmpRoot, "data")),
    );

    // The row is signed but has no `source_registry`, so the daemon never hands it to `collect`;
    // NO_NETWORK would reject any request, and forcePoll resolves.
    await deps.forcePoll();
    expect(deps.cache.list()).toHaveLength(0);
  });

  it("lines 80-82: malformed manifest JSON → row silently skipped (no throw)", async () => {
    tmpRoot = mkdtempSync(join(tmpdir(), "nimbus-au-init-malformed-"));
    const db = freshDb();
    const extDir = join(tmpRoot, "bad-json-ext");
    // Provide a raw, invalid JSON string to trigger the catch block.
    await stageExtension({
      db,
      dir: extDir,
      id: "bad.json.ext",
      rawManifestOverride: "{ this is not valid JSON !!!",
    });

    const { deps } = createAutoUpdateRuntime(
      baseOpts(db, join(tmpRoot, "extensions"), join(tmpRoot, "data")),
    );

    // Should NOT throw; the catch silently skips the malformed row.
    await deps.forcePoll();
    expect(deps.cache.list()).toHaveLength(0);
  });
});

// ---------------------------------------------------------------------------
// Describe: getInstalledVersion and hasPrevVersion (lines 201-210)
// ---------------------------------------------------------------------------

describe("auto-update-init: getInstalledVersion and hasPrevVersion", () => {
  let tmpRoot: string;
  afterEach(() => {
    try {
      if (tmpRoot) rmSync(tmpRoot, { recursive: true, force: true });
    } catch {
      // best-effort
    }
  });

  it("getInstalledVersion returns null when no row exists for id (line 203: ?? null branch)", async () => {
    tmpRoot = mkdtempSync(join(tmpdir(), "nimbus-au-init-getver-"));
    const db = freshDb();
    // No extension rows inserted.
    const { deps } = createAutoUpdateRuntime(
      baseOpts(db, join(tmpRoot, "extensions"), join(tmpRoot, "data")),
    );

    const result = await deps.getInstalledVersion("not.installed");
    expect(result).toBeNull();
  });

  it("getInstalledVersion returns version string when row exists (line 203: row?.version path)", async () => {
    tmpRoot = mkdtempSync(join(tmpdir(), "nimbus-au-init-getver2-"));
    const db = freshDb();
    const extDir = join(tmpRoot, "ext-getver");
    await stageExtension({ db, dir: extDir, id: "ext.getver", version: "2.3.4" });

    const { deps } = createAutoUpdateRuntime(
      baseOpts(db, join(tmpRoot, "extensions"), join(tmpRoot, "data")),
    );

    const result = await deps.getInstalledVersion("ext.getver");
    expect(result).toBe("2.3.4");
  });

  it("hasPrevVersion returns false when no row exists for id (line 207: !row branch)", async () => {
    tmpRoot = mkdtempSync(join(tmpdir(), "nimbus-au-init-prevver-"));
    const db = freshDb();
    const { deps } = createAutoUpdateRuntime(
      baseOpts(db, join(tmpRoot, "extensions"), join(tmpRoot, "data")),
    );

    const result = await deps.hasPrevVersion("not.installed", "1.0.0");
    expect(result).toBe(false);
  });

  it("hasPrevVersion returns false when row exists but prev/<version> dir does NOT exist", async () => {
    tmpRoot = mkdtempSync(join(tmpdir(), "nimbus-au-init-prevno-"));
    const db = freshDb();
    const extDir = join(tmpRoot, "ext-prevno");
    await stageExtension({ db, dir: extDir, id: "ext.prevno", version: "1.0.0" });

    const { deps } = createAutoUpdateRuntime(
      baseOpts(db, join(tmpRoot, "extensions"), join(tmpRoot, "data")),
    );

    // prev/1.0.0 does NOT exist on disk.
    const result = await deps.hasPrevVersion("ext.prevno", "1.0.0");
    expect(result).toBe(false);
  });

  it("hasPrevVersion returns true when row exists AND prev/<version> dir exists (line 209: existsSync true)", async () => {
    tmpRoot = mkdtempSync(join(tmpdir(), "nimbus-au-init-prevyes-"));
    const db = freshDb();
    const extDir = join(tmpRoot, "ext-prevyes");
    await stageExtension({ db, dir: extDir, id: "ext.prevyes", version: "1.0.0" });

    // Manually create the prev/<version> directory in the versions area.
    const prevDir = prevVersionDir(join(tmpRoot, "extensions"), "ext.prevyes", "1.0.0");
    mkdirSync(prevDir, { recursive: true });

    expect(existsSync(prevDir)).toBe(true);

    const { deps } = createAutoUpdateRuntime(
      baseOpts(db, join(tmpRoot, "extensions"), join(tmpRoot, "data")),
    );

    const result = await deps.hasPrevVersion("ext.prevyes", "1.0.0");
    expect(result).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// Describe: fetchManifest mapping branches via fake HTTP server (lines 133,139,143,145,147)
// ---------------------------------------------------------------------------

describe("auto-update-init: hasRunGrant (extension runtime PR 3)", () => {
  let tmpRoot: string;
  afterEach(() => {
    try {
      if (tmpRoot) rmSync(tmpRoot, { recursive: true, force: true });
    } catch {
      // best-effort
    }
  });

  it("answers from the run-grant store", async () => {
    tmpRoot = mkdtempSync(join(tmpdir(), "nimbus-au-init-grant-"));
    const db = freshDb();
    await stageExtension({ db, dir: join(tmpRoot, "ext"), id: "com.example.g" });
    const { deps } = createAutoUpdateRuntime(
      baseOpts(db, join(tmpRoot, "extensions"), join(tmpRoot, "data")),
    );
    expect(await deps.hasRunGrant?.("com.example.g")).toBe(false);
    upsertRunGrant(db, {
      extension_id: "com.example.g",
      service_id: "ext_com_example_g",
      version: "1.0.0",
      tree_digest: "c".repeat(64),
      permissions_json: "{}",
      model_access: 0,
      approved_at: 1,
      credentials_json: "{}",
    });
    expect(await deps.hasRunGrant?.("com.example.g")).toBe(true);
    db.close();
  });
});

describe("withUpdateAppliedHook", () => {
  const update = { id: "x.ext" } as unknown as AvailableUpdate;

  it("calls the hook with the id only after the update applied", async () => {
    const seen: string[] = [];
    await withUpdateAppliedHook(
      async () => {
        seen.push("performed");
      },
      (id) => seen.push(`applied:${id}`),
    )(update);
    expect(seen).toEqual(["performed", "applied:x.ext"]);
  });

  it("never calls it when the update failed", async () => {
    const seen: string[] = [];
    const run = withUpdateAppliedHook(
      async () => {
        throw new Error("swap_failed");
      },
      (id) => seen.push(id),
    );
    await expect(run(update)).rejects.toThrow("swap_failed");
    expect(seen).toEqual([]);
  });

  it("a throwing hook does not report a committed update as failed", async () => {
    const seen: string[] = [];
    const run = withUpdateAppliedHook(
      async () => {
        seen.push("performed");
      },
      (id) => {
        seen.push(`hook:${id}`);
        throw new Error("refresh failed");
      },
    );
    await expect(run(update)).resolves.toBeUndefined();
    expect(seen).toEqual(["performed", "hook:x.ext"]);
  });
});

describe("auto-update-init: verifiedPublisherOf (trust layer PR 3c)", () => {
  it("answers R6 from the trust store with the update's own key and source registry", async () => {
    const { signTrustStatement, publisherKeyFingerprint } = await import(
      "@nimbus-dev/registry-format"
    );
    const nacl = (await import("tweetnacl")).default;
    const { replaceCurrentVerifications } = await import("./trust/trust-store.ts");
    const root = mkdtempSync(join(tmpdir(), "nimbus-au-init-badge-"));
    try {
      const db = freshDb();
      const { deps } = createAutoUpdateRuntime(
        baseOpts(db, join(root, "extensions"), join(root, "data")),
      );
      const pubKey = Buffer.from(new Uint8Array(32).fill(9)).toString("base64");
      const seed = Uint8Array.from({ length: 32 }, (_, i) => i + 33);
      const nimbusKey = Buffer.from(nacl.sign.keyPair.fromSeed(seed).publicKey).toString("base64");
      const cached = {
        publisherId: "acme",
        publisherKeyFingerprint: publisherKeyFingerprint(pubKey),
        sourceRegistry: "main",
        rootFingerprint: "c".repeat(32),
      } as Parameters<NonNullable<typeof deps.verifiedPublisherOf>>[0];
      expect(deps.verifiedPublisherOf?.(cached)).toBeNull();
      const vouch = await signTrustStatement(
        {
          kind: "publisher.verified",
          issuedAt: "2026-10-27T12:00:00Z",
          signerKey: nimbusKey,
          publisherId: "acme",
          keys: [pubKey],
          github: "acme-dev",
          verifiedAt: "2026-10-20T00:00:00Z",
        },
        seed,
      );
      replaceCurrentVerifications(db, [vouch], nimbusKey, 1);
      expect(deps.verifiedPublisherOf?.(cached)).toEqual({
        github: "acme-dev",
        verifiedAt: "2026-10-20T00:00:00Z",
      });
      db.close();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("currentQualityChange: the informational read has its own deadline", () => {
  const cached = {
    id: "com.example.q",
    fromVersion: "1.0.0",
    toVersion: "1.1.0",
  } as AvailableUpdate;
  const neverSettling = {
    resolver: { readRootIndex: () => new Promise(() => undefined) },
  } as unknown as UpdatePlan;

  it("states the deadline as 5 seconds", () => {
    expect(QUALITY_READ_DEADLINE_MS).toBe(5_000);
  });

  it("answers unreadable when the read never settles, without waiting for it", async () => {
    const started = Date.now();
    const change = await currentQualityChange(cached, neverSettling, 20);
    expect(Date.now() - started).toBeLessThan(2_000);
    expect(change).toEqual(qualityUnreadable());
  });

  it("a read that settles in time is not cut short", async () => {
    const plan = {
      resolver: { readRootIndex: async () => ({ extensions: {} }) },
    } as unknown as UpdatePlan;
    const change = await currentQualityChange(cached, plan, 60_000);
    expect(change.state === "not-compared" && change.why).toBe("candidate-gone");
  });

  it("a read that rejects after the deadline raises no unhandled rejection", async () => {
    let rejectLate: (e: Error) => void = () => undefined;
    const plan = {
      resolver: { readRootIndex: () => new Promise((_, rej) => (rejectLate = rej)) },
    } as unknown as UpdatePlan;
    const change = await currentQualityChange(cached, plan, 10);
    expect(change).toEqual(qualityUnreadable());
    rejectLate(new Error("late"));
    await new Promise((r) => setTimeout(r, 20));
  });
});
