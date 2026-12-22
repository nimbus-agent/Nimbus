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

/** What the machine held before the rotation: what a failure puts back. */
interface AnchorBefore {
  readonly priv: string | null;
  readonly pub: string | null;
  readonly pinRow: ReturnType<PolicyStore["loadAnchorPin"]>;
  readonly persisted: PersistedPolicy | undefined;
}

/** The policy in force signed with the new seed, and its parse as verified under the new pubkey. */
interface ResignedPolicy {
  readonly copy: PersistedPolicy;
  readonly parsed: NonNullable<ReturnType<typeof verifyCandidate>>;
}

/** Which policy-store writes the rotation has made, so a failure undoes only those. */
interface AnchorMoved {
  persisted: boolean;
  pin: boolean;
}

/** `null` when the policy could not be signed or its new signature does not verify. */
function resignInForce(
  persisted: PersistedPolicy,
  pair: { readonly priv: string; readonly pub: string },
  resign: NonNullable<RotateAnchorDeps["resign"]>,
): ResignedPolicy | null {
  const sig = resign(persisted.toml, pair.priv);
  if (sig === null) return null;
  const parsed = verifyCandidate(persisted.toml, sig, pair.pub);
  return parsed === null ? null : { copy: { ...persisted, sig }, parsed };
}

/** Overwrite the privkey, then the pubkey; throws unless both read back as the pair written. */
async function storeNewPair(
  vault: NimbusVault,
  pair: { readonly priv: string; readonly pub: string },
): Promise<void> {
  await vault.set(POLICY_SIGNING_PRIVKEY, pair.priv);
  await vault.set(POLICY_SIGNING_PUBKEY, pair.pub);
  const priv = await vault.get(POLICY_SIGNING_PRIVKEY);
  const pub = await vault.get(POLICY_SIGNING_PUBKEY);
  if (priv !== pair.priv || pub !== pair.pub || !isMatchingKeypair(priv, pub)) {
    throw new Error("the stored anchor keypair did not read back as the pair written");
  }
}

/**
 * Persist the re-signed policy and pin the new pubkey, unless the pin is frozen. Synchronous from the
 * freeze check through the re-pin (no await), so a freeze set during the Vault writes is never
 * cleared by `pinAnchorPubkey`.
 */
function movePolicyAndPin(
  deps: RotateAnchorDeps,
  newPub: string,
  resigned: ResignedPolicy | undefined,
  moved: AnchorMoved,
): void {
  const { store, gate, nowMs } = deps;
  if (store.isFrozen()) return;
  if (resigned !== undefined) {
    store.persist(resigned.copy);
    moved.persisted = true;
  }
  store.pinAnchorPubkey(newPub, "manual", nowMs);
  moved.pin = true;
  if (resigned !== undefined) {
    gate.applyVerified(resigned.parsed, resigned.copy, gate.status().pendingRestart);
  }
}

/** Put back everything the rotation moved. Each part is tried on its own; the failures are returned. */
async function undoRotation(
  deps: RotateAnchorDeps,
  before: AnchorBefore,
  moved: AnchorMoved,
): Promise<string[]> {
  const { vault, store } = deps;
  const { persisted, pinRow } = before;
  const problems: string[] = [];
  const undo = async (what: string, fn: () => unknown): Promise<void> => {
    try {
      await fn();
    } catch (e) {
      problems.push(`restoring ${what} failed: ${errText(e)}`);
    }
  };
  await undo("the anchor privkey", () =>
    restoreVaultValue(vault, POLICY_SIGNING_PRIVKEY, before.priv),
  );
  await undo("the anchor pubkey", () =>
    restoreVaultValue(vault, POLICY_SIGNING_PUBKEY, before.pub),
  );
  if (moved.persisted && persisted !== undefined) {
    await undo("the persisted policy", () => store.persist(persisted));
  }
  if (moved.pin && pinRow !== undefined) {
    await undo("the anchor pin", () => store.restoreAnchorPin(pinRow));
  }
  return problems;
}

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
  const { vault, store } = deps;
  const priv = await vault.get(POLICY_SIGNING_PRIVKEY);
  const pub = await vault.get(POLICY_SIGNING_PUBKEY);
  if (priv === null && pub === null) return { outcome: "nothing_to_do" };

  const before: AnchorBefore = {
    priv,
    pub,
    pinRow: store.loadAnchorPin(),
    persisted: store.load(),
  };
  const selfGoverned = pub !== null && before.pinRow?.pubkey === pub && !store.isFrozen();
  const kp = generateEd25519Keypair();
  const pair = { priv: encodeBase64(kp.privkey), pub: encodeBase64(kp.pubkey) };

  // Re-sign first: a failure here has written nothing.
  const inForce = selfGoverned ? before.persisted : undefined;
  const resigned =
    inForce === undefined ? undefined : resignInForce(inForce, pair, deps.resign ?? defaultResign);
  if (resigned === null) {
    return { outcome: "failed", error: "could not re-sign the policy in force with the new key" };
  }

  const moved: AnchorMoved = { persisted: false, pin: false };
  try {
    await storeNewPair(vault, pair);
    if (selfGoverned) movePolicyAndPin(deps, pair.pub, resigned, moved);
    return { outcome: "done" };
  } catch (e) {
    const problems = await undoRotation(deps, before, moved);
    return { outcome: "failed", error: [errText(e), ...problems].join("; ") };
  }
}
