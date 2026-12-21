import { encodeBase64 } from "../util/base64.ts";
import {
  ensureVaultEd25519Keypair,
  generateEd25519Keypair,
  isMatchingKeypair,
} from "../util/ed25519.ts";
import type { NimbusVault } from "../vault/nimbus-vault.ts";
import { type PolicyGate, verifyCandidate } from "./policy-gate.ts";
import { signPolicy } from "./policy-signing.ts";
import type { PersistedPolicy, PolicyStore } from "./policy-store.ts";

/** Vault key for the anchor's Ed25519 signing seed (base64). NEVER leaves the Vault. */
export const POLICY_SIGNING_PRIVKEY = "policy.signing.privkey";
/** Vault key for the anchor's Ed25519 public key (base64). Safe to surface (it's pinned locally). */
export const POLICY_SIGNING_PUBKEY = "policy.signing.pubkey";

/**
 * Resolve the anchor signing keypair from the Vault, generating + storing it on first use. The
 * private seed is Vault-only — it is read here solely to thread into the in-process signing call;
 * it is never returned over IPC/HTTP, persisted to a DB column, or logged.
 *
 * A stored pair is reused only when both halves decode to 32 bytes AND the pubkey derives from the
 * privkey; anything else (absent, corrupt, or a mismatched pair left by a crash between the two
 * Vault writes) is regenerated, never silently reused.
 */
export async function ensureAnchorKeypair(
  vault: NimbusVault,
): Promise<{ privkeyB64: string; pubkeyB64: string }> {
  return ensureVaultEd25519Keypair(vault, POLICY_SIGNING_PRIVKEY, POLICY_SIGNING_PUBKEY);
}

/**
 * Whether this machine governs itself as a policy anchor: its pinned anchor key is its OWN stored
 * anchor public key. Read-only. `nimbus panic` reports an anchor rotation (plan and run alike) only
 * then; a pair no peer here trusts rotates silently. A FROZEN self-pin still counts: the pair
 * rotates and is reported, but `rotateAnchorKeypair` does not re-pin while frozen, so the freeze
 * note's advice (freeze the peers too) holds either way.
 */
export async function anchorPinIsOwnKey(
  vault: NimbusVault,
  store: Pick<PolicyStore, "loadAnchorPin">,
): Promise<boolean> {
  const pub = await vault.get(POLICY_SIGNING_PUBKEY);
  return pub !== null && store.loadAnchorPin()?.pubkey === pub;
}

export interface RotateAnchorDeps {
  readonly vault: NimbusVault;
  readonly store: PolicyStore;
  readonly gate: PolicyGate;
  readonly nowMs: number;
  /** Test seam: re-sign the persisted TOML with the new seed; `null` means it could not. */
  readonly resign?: (toml: string, privkeyB64: string) => string | null;
}

export interface RotateAnchorResult {
  readonly outcome: "done" | "nothing_to_do" | "failed";
  readonly error?: string;
}

function defaultResign(toml: string, privkeyB64: string): string | null {
  try {
    return signPolicy(toml, privkeyB64);
  } catch {
    return null;
  }
}

async function restoreVaultValue(
  vault: NimbusVault,
  key: string,
  old: string | null,
): Promise<void> {
  if (old === null) await vault.delete(key);
  else await vault.set(key, old);
}

const errText = (e: unknown): string => (e instanceof Error ? e.message : String(e));

/**
 * Rotate the policy anchor keypair (`nimbus panic`). `nothing_to_do` when the Vault holds no anchor
 * keypair (this machine is not an anchor).
 *
 * When this machine governs itself (its pin is its own old pubkey, and the pin is not frozen), the
 * policy in force is re-signed with the new seed and verified under the new pubkey before anything
 * is written. Then the new privkey and then the new pubkey OVERWRITE the old ones in the Vault; both
 * are read back and the pubkey is checked to derive from the privkey; a mismatch restores the old
 * pair. A crash between the two writes leaves a mismatched pair, which boot regenerates rather than
 * reuses (`ensureAnchorKeypair`'s derivation check). Then the re-signed copy is persisted (same
 * metadata, new sig) and the pin moves to the new pubkey. With no persisted policy, only the pair and
 * the pin move. When the pin is another anchor's key, absent, or frozen, only the pair rotates: the
 * pin is a trust decision this step does not make, and a re-pin would clear a freeze. The freeze is
 * read again right before the persist and re-pin, with no await in between, so a freeze set while
 * the Vault writes were in flight is kept (the rotation then moves the pair only).
 *
 * Any failure restores the old Vault values, the exact pin row and the persisted copy, and returns
 * `failed`.
 */
export async function rotateAnchorKeypair(deps: RotateAnchorDeps): Promise<RotateAnchorResult> {
  const { vault, store, gate, nowMs } = deps;
  const oldPriv = await vault.get(POLICY_SIGNING_PRIVKEY);
  const oldPub = await vault.get(POLICY_SIGNING_PUBKEY);
  if (oldPriv === null && oldPub === null) return { outcome: "nothing_to_do" };

  const oldPinRow = store.loadAnchorPin();
  const persisted = store.load();
  const selfGoverned = oldPub !== null && oldPinRow?.pubkey === oldPub && !store.isFrozen();

  const kp = generateEd25519Keypair();
  const newPriv = encodeBase64(kp.privkey);
  const newPub = encodeBase64(kp.pubkey);

  // Re-sign first: a failure here has written nothing.
  let resigned:
    | { copy: PersistedPolicy; parsed: NonNullable<ReturnType<typeof verifyCandidate>> }
    | undefined;
  if (selfGoverned && persisted !== undefined) {
    const sig = (deps.resign ?? defaultResign)(persisted.toml, newPriv);
    const parsed = sig === null ? null : verifyCandidate(persisted.toml, sig, newPub);
    if (sig === null || parsed === null) {
      return { outcome: "failed", error: "could not re-sign the policy in force with the new key" };
    }
    resigned = { copy: { ...persisted, sig }, parsed };
  }

  let pinMoved = false;
  let persistedMoved = false;
  try {
    await vault.set(POLICY_SIGNING_PRIVKEY, newPriv);
    await vault.set(POLICY_SIGNING_PUBKEY, newPub);
    const readPriv = await vault.get(POLICY_SIGNING_PRIVKEY);
    const readPub = await vault.get(POLICY_SIGNING_PUBKEY);
    if (readPriv !== newPriv || readPub !== newPub || !isMatchingKeypair(readPriv, readPub)) {
      throw new Error("the stored anchor keypair did not read back as the pair written");
    }
    // Re-read the freeze here: synchronous from this check through the re-pin (no await), so a
    // freeze set during the Vault writes above is never cleared by `pinAnchorPubkey`.
    if (selfGoverned && !store.isFrozen()) {
      if (resigned !== undefined) {
        store.persist(resigned.copy);
        persistedMoved = true;
      }
      store.pinAnchorPubkey(newPub, "manual", nowMs);
      pinMoved = true;
      if (resigned !== undefined) {
        gate.applyVerified(resigned.parsed, resigned.copy, gate.status().pendingRestart);
      }
    }
    return { outcome: "done" };
  } catch (e) {
    const problems = [errText(e)];
    const undo = async (what: string, fn: () => unknown): Promise<void> => {
      try {
        await fn();
      } catch (u) {
        problems.push(`restoring ${what} failed: ${errText(u)}`);
      }
    };
    await undo("the anchor privkey", () =>
      restoreVaultValue(vault, POLICY_SIGNING_PRIVKEY, oldPriv),
    );
    await undo("the anchor pubkey", () => restoreVaultValue(vault, POLICY_SIGNING_PUBKEY, oldPub));
    if (persistedMoved && persisted !== undefined) {
      await undo("the persisted policy", () => store.persist(persisted));
    }
    if (pinMoved && oldPinRow !== undefined) {
      await undo("the anchor pin", () => store.restoreAnchorPin(oldPinRow));
    }
    return { outcome: "failed", error: problems.join("; ") };
  }
}
