import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { CURRENT_SCHEMA_VERSION } from "../index/local-index.ts";
import { runIndexedSchemaMigrations } from "../index/migrations/runner.ts";
import { STEPS_V114_PLUS } from "../index/migrations/steps-v114-plus.ts";
import { checkLanMethodAllowed } from "../ipc/lan-rpc.ts";
import { dispatchPolicyFreezeRpc, freezePolicyAnchor } from "../ipc/policy-freeze-rpc.ts";
import type { PolicyRpcCtx } from "../ipc/policy-rpc.ts";
import type { ClientKind } from "../ipc/server/client-kind.ts";
import { encodeBase64 } from "../util/base64.ts";
import { generateEd25519Keypair } from "../util/ed25519.ts";
import { authorPolicy } from "./policy-author.ts";
import { type LocalBaseline, PolicyGate } from "./policy-gate.ts";
import { refreshPolicy } from "./policy-runtime.ts";
import { signPolicy } from "./policy-signing.ts";
import { PolicyStore } from "./policy-store.ts";
import { parsePolicyToml } from "./policy-toml.ts";
import { trustAnchorPubkey } from "./policy-trust.ts";

const BASELINE: LocalBaseline = {
  retentionDays: 7,
  hitlRequired: new Set(),
  quorum: new Map(),
  capabilitiesDisabled: new Set(),
};

const policyToml = (version: number, minDays: number): string =>
  `[policy]\nversion=${String(version)}\norg="acme"\n[policy.retention]\nmin_days=${String(minDays)}\n`;

function freshDb(): Database {
  const db = new Database(":memory:");
  runIndexedSchemaMigrations(db, CURRENT_SCHEMA_VERSION);
  return db;
}

/** A peer that pinned the anchor's key and applied its version-2 policy (30 days). */
async function governedPeer() {
  const db = freshDb();
  const store = new PolicyStore(db);
  const gate = new PolicyGate(store, BASELINE);
  const kp = generateEd25519Keypair();
  const priv = encodeBase64(kp.privkey);
  const pub = encodeBase64(kp.pubkey);
  store.pinAnchorPubkey(pub, "manual", 1);
  const toml = policyToml(2, 30);
  const out = await refreshPolicy({
    store,
    gate,
    pinnedPubkey: pub,
    nowMs: 100,
    fetch: async () => ({ toml, sig: signPolicy(toml, priv) }),
  });
  expect(out.applied).toBe(true);
  return { db, store, gate, priv, pub };
}

describe("PolicyStore freeze flag", () => {
  test("setFrozen with no pin row returns false and isFrozen stays false", () => {
    const db = freshDb();
    const store = new PolicyStore(db);
    expect(store.setFrozen(true)).toBe(false);
    expect(store.isFrozen()).toBe(false);
    db.close();
  });

  test("setFrozen on a pinned anchor persists; a re-pin clears it", () => {
    const db = freshDb();
    const store = new PolicyStore(db);
    store.pinAnchorPubkey("PUB", "manual", 1);
    expect(store.isFrozen()).toBe(false);
    expect(store.setFrozen(true)).toBe(true);
    expect(store.isFrozen()).toBe(true);
    expect(new PolicyStore(db).isFrozen()).toBe(true);
    store.pinAnchorPubkey("NEWPUB", "manual", 2);
    expect(store.isFrozen()).toBe(false);
    db.close();
  });

  test("a re-pin through policy.trust (trustAnchorPubkey) clears the freeze", () => {
    const db = freshDb();
    const store = new PolicyStore(db);
    store.pinAnchorPubkey(encodeBase64(generateEd25519Keypair().pubkey), "manual", 1);
    store.setFrozen(true);
    trustAnchorPubkey(store, encodeBase64(generateEd25519Keypair().pubkey), 2);
    expect(store.isFrozen()).toBe(false);
    db.close();
  });
});

describe("policy.trust while frozen", () => {
  test("re-pinning the SAME frozen key is refused (same_key_while_frozen) and the freeze stays", () => {
    const db = freshDb();
    const store = new PolicyStore(db);
    const pub = encodeBase64(generateEd25519Keypair().pubkey);
    store.pinAnchorPubkey(pub, "manual", 1);
    store.setFrozen(true);
    expect(() => trustAnchorPubkey(store, pub, 2)).toThrow(/same_key_while_frozen/);
    expect(store.isFrozen()).toBe(true);
    expect(store.loadAnchorPin()?.pinnedAt).toBe(1);
    db.close();
  });

  test("re-pinning the same key when NOT frozen is allowed", () => {
    const db = freshDb();
    const store = new PolicyStore(db);
    const pub = encodeBase64(generateEd25519Keypair().pubkey);
    store.pinAnchorPubkey(pub, "manual", 1);
    expect(() => trustAnchorPubkey(store, pub, 2)).not.toThrow();
    db.close();
  });
});

describe("a frozen peer refuses every policy update", () => {
  test("a forged bundle on a frozen peer is bad_signature, not frozen", async () => {
    const { db, store, gate, pub } = await governedPeer();
    store.setFrozen(true);
    const forger = generateEd25519Keypair();
    const toml = policyToml(3, 1);
    const out = await refreshPolicy({
      store,
      gate,
      pinnedPubkey: pub,
      nowMs: 200,
      fetch: async () => ({ toml, sig: signPolicy(toml, encodeBase64(forger.privkey)) }),
    });
    expect(out).toEqual({ applied: false, reason: "bad_signature" });
    expect(gate.enforced().retentionDays).toBe(30);
    db.close();
  });

  test("an update signed by the pinned key is refused; the last valid policy stays in force", async () => {
    const { db, store, gate, priv, pub } = await governedPeer();
    store.setFrozen(true);
    const newer = policyToml(3, 1);
    const out = await refreshPolicy({
      store,
      gate,
      pinnedPubkey: pub,
      nowMs: 200,
      fetch: async () => ({ toml: newer, sig: signPolicy(newer, priv) }),
    });
    expect(out.applied).toBe(false);
    expect(out.reason).toBe("frozen");
    expect(gate.enforced().retentionDays).toBe(30);
    expect(gate.status().version).toBe(2);
    expect(store.load()?.version).toBe(2);

    // Restart: a new gate over the same DB still enforces the last valid policy, still frozen.
    const restarted = new PolicyGate(store, BASELINE);
    expect(restarted.status().signatureValid).toBe(true);
    expect(restarted.status().version).toBe(2);
    expect(restarted.enforced().retentionDays).toBe(30);
    expect(new PolicyStore(db).isFrozen()).toBe(true);
    db.close();
  });

  test("anchor authoring on a frozen install is refused before anything is pinned or persisted", async () => {
    const { db, store, gate, pub } = await governedPeer();
    store.setFrozen(true);
    const other = generateEd25519Keypair();
    const r = authorPolicy(
      {
        store,
        gate,
        db,
        privkeyB64: encodeBase64(other.privkey),
        pubkeyB64: encodeBase64(other.pubkey),
        nowMs: 300,
      },
      policyToml(9, 1),
    );
    expect(r.ok).toBe(false);
    expect(store.getAnchorPubkey()).toBe(pub);
    expect(store.isFrozen()).toBe(true);
    expect(store.load()?.version).toBe(2);
    expect(gate.enforced().retentionDays).toBe(30);
    db.close();
  });

  test("PolicyGate.applyVerified itself refuses while frozen", async () => {
    const { db, store, gate } = await governedPeer();
    store.setFrozen(true);
    const toml = policyToml(7, 1);
    const persisted = {
      toml,
      sig: "unused",
      org: "acme",
      version: 7,
      fetchedAt: 600,
      source: "peer" as const,
    };
    expect(gate.applyVerified(parsePolicyToml(toml), persisted, false)).toBe(false);
    expect(gate.status().version).toBe(2);
    expect(gate.enforced().retentionDays).toBe(30);
    db.close();
  });

  test("re-pinning to the new anchor key clears the freeze and admits its policy", async () => {
    const { db, store, gate } = await governedPeer();
    store.setFrozen(true);
    const next = generateEd25519Keypair();
    const nextPub = encodeBase64(next.pubkey);
    store.pinAnchorPubkey(nextPub, "manual", 400);
    expect(store.isFrozen()).toBe(false);
    const toml = policyToml(4, 45);
    const out = await refreshPolicy({
      store,
      gate,
      pinnedPubkey: nextPub,
      nowMs: 500,
      fetch: async () => ({ toml, sig: signPolicy(toml, encodeBase64(next.privkey)) }),
    });
    expect(out.applied).toBe(true);
    expect(gate.enforced().retentionDays).toBe(45);
    db.close();
  });
});

describe("policy.freeze IPC", () => {
  function ctxFor(db: Database, store: PolicyStore): PolicyRpcCtx {
    const unused = (): never => {
      throw new Error("not used");
    };
    return {
      showPolicy: unused,
      signPolicy: unused,
      trustPubkey: unused,
      refetch: unused,
      purge: unused,
      isAnchor: true,
      freeze: () => freezePolicyAnchor({ store, db, nowMs: 1234 }),
    };
  }

  const auditRows = (db: Database) =>
    db
      .query("SELECT action_type, action_json FROM audit_log WHERE action_type = 'policy.freeze'")
      .all() as Array<{ action_type: string; action_json: string }>;

  test("answers no_anchor_pinned when nothing is pinned, and audits it", async () => {
    const db = freshDb();
    const store = new PolicyStore(db);
    const out = await dispatchPolicyFreezeRpc("policy.freeze", "cli", ctxFor(db, store));
    expect(out).toEqual({ kind: "hit", value: { frozen: false, reason: "no_anchor_pinned" } });
    expect(auditRows(db)).toHaveLength(1);
    db.close();
  });

  test("freezes a pinned anchor for cli and ui, and audits it", async () => {
    for (const kind of ["cli", "ui"] as const) {
      const db = freshDb();
      const store = new PolicyStore(db);
      store.pinAnchorPubkey("PUB", "manual", 1);
      const out = await dispatchPolicyFreezeRpc("policy.freeze", kind, ctxFor(db, store));
      expect(out).toEqual({ kind: "hit", value: { frozen: true } });
      expect(store.isFrozen()).toBe(true);
      const rows = auditRows(db);
      expect(rows).toHaveLength(1);
      expect(JSON.parse(rows[0]?.action_json ?? "{}")).toEqual({ frozen: true });
      db.close();
    }
  });

  test("is refused to every kind that is not an owner writer, before anything changes", async () => {
    const refused: ClientKind[] = ["editor", "mcp", "http", "unknown", "chatops", "fleet", "push"];
    for (const kind of refused) {
      const db = freshDb();
      const store = new PolicyStore(db);
      store.pinAnchorPubkey("PUB", "manual", 1);
      await expect(
        dispatchPolicyFreezeRpc("policy.freeze", kind, ctxFor(db, store)),
      ).rejects.toThrow(/ERR_POLICY_FREEZE_FORBIDDEN_CLIENT/);
      expect(store.isFrozen()).toBe(false);
      expect(auditRows(db)).toHaveLength(0);
      db.close();
    }
  });

  test("other methods are a miss", async () => {
    const db = freshDb();
    const store = new PolicyStore(db);
    expect(await dispatchPolicyFreezeRpc("policy.show", "cli", ctxFor(db, store))).toEqual({
      kind: "miss",
    });
    db.close();
  });

  test("is refused over LAN, read-only and write-allowed peers alike", () => {
    for (const writeAllowed of [false, true]) {
      expect(() => checkLanMethodAllowed("policy.freeze", { peerId: "p", writeAllowed })).toThrow(
        /not callable over LAN/,
      );
    }
  });
});

describe("V118 migration", () => {
  test("a V117 database migrates to V118 with frozen defaulting to 0 on an existing pin", () => {
    const db = new Database(":memory:");
    runIndexedSchemaMigrations(db, 117);
    db.run(
      "INSERT INTO policy_anchor_pin (id, pubkey, pinned_at, source) VALUES (1, 'PUB', 1, 'manual')",
    );
    runIndexedSchemaMigrations(db, 118);
    expect(db.query("PRAGMA user_version").get()).toEqual({ user_version: 118 });
    expect(db.query("SELECT frozen FROM policy_anchor_pin WHERE id = 1").get()).toEqual({
      frozen: 0,
    });
    expect(() => db.run("UPDATE policy_anchor_pin SET frozen = 2 WHERE id = 1")).toThrow();
    db.close();
  });

  test("CURRENT_SCHEMA_VERSION is 118 and STEPS_V114_PLUS ends at it", () => {
    expect(CURRENT_SCHEMA_VERSION).toBe(118);
    expect(STEPS_V114_PLUS.at(-1)?.toVersion).toBe(118);
  });
});
