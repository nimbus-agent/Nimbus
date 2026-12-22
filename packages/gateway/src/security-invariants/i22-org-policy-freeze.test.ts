import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { CURRENT_SCHEMA_VERSION } from "../index/local-index.ts";
import { runIndexedSchemaMigrations } from "../index/migrations/runner.ts";
import { checkLanMethodAllowed, LanError } from "../ipc/lan-rpc.ts";
import { type LocalBaseline, PolicyGate } from "../policy/policy-gate.ts";
import { refreshPolicy } from "../policy/policy-runtime.ts";
import { signPolicy } from "../policy/policy-signing.ts";
import { PolicyStore } from "../policy/policy-store.ts";
import { encodeBase64 } from "../util/base64.ts";
import { generateEd25519Keypair } from "../util/ed25519.ts";

/**
 * I22 enforcement, the freeze case (`nimbus policy freeze`, V118). A sibling of
 * `i22-org-policy.test.ts`, which sits at its file-size baseline and may not grow.
 */
describe("I22 — a frozen anchor pin applies no policy, even a validly signed one", () => {
  const baseline: LocalBaseline = {
    retentionDays: 7,
    hitlRequired: new Set(),
    quorum: new Map(),
    capabilitiesDisabled: new Set(),
  };

  test("frozen ⇒ a bundle signed by the pinned key is not applied, persisted, or rehydrated", async () => {
    const db = new Database(":memory:");
    runIndexedSchemaMigrations(db, CURRENT_SCHEMA_VERSION);
    const store = new PolicyStore(db);
    const kp = generateEd25519Keypair();
    const pub = encodeBase64(kp.pubkey);
    store.pinAnchorPubkey(pub, "manual", 1);
    const gate = new PolicyGate(store, baseline);
    expect(store.setFrozen(true)).toBe(true);

    const toml = `[policy]\nversion=1\norg="acme"\n[policy.retention]\nmin_days=60\n`;
    const out = await refreshPolicy({
      store,
      gate,
      pinnedPubkey: pub,
      nowMs: 10,
      fetch: async () => ({ toml, sig: signPolicy(toml, encodeBase64(kp.privkey)) }),
    });

    expect(out).toEqual({ applied: false, reason: "frozen" });
    expect(gate.status().signatureValid).toBe(false);
    expect(gate.enforced().retentionDays).toBe(7);
    expect(store.load()).toBeUndefined();
    expect(new PolicyGate(store, baseline).enforced().retentionDays).toBe(7);
    db.close();
  });

  test("a LAN peer cannot freeze or re-pin this machine's anchor, even with a write grant", () => {
    const peer = { peerId: "p", writeAllowed: true };
    // The whole `policy` namespace is refused: `policy.trust` would let a peer pin its own anchor.
    for (const method of ["policy.freeze", "policy.trust", "policy.sign", "policy.refetch"]) {
      expect(() => checkLanMethodAllowed(method, peer)).toThrow(LanError);
    }
    expect(() => checkLanMethodAllowed("federation.query", peer)).not.toThrow(); // negative control
  });
});
