/**
 * The key steps of `nimbus panic` (spec § Step order, steps 7–8, and the ChatOps salt of step 2).
 * This file only orchestrates: every Vault key name stays in the module that owns it (D21 confines
 * the share seed's name to `share/share-keypair.ts`), so nothing here names a Vault key. No result
 * carries a key or salt value.
 */
import { rotateChannelSalt } from "../chatops/channel-salt.ts";
import { rotateFederationIdentity } from "../federation/federation-identity.ts";
import { anchorPinIsOwnKey, rotateAnchorKeypair } from "../policy/anchor-keypair.ts";
import type { PolicyGate } from "../policy/policy-gate.ts";
import type { PolicyStore } from "../policy/policy-store.ts";
import { rotateShareKeypair } from "../share/share-keypair.ts";
import { rotateToolgenKeypair } from "../toolgen/toolgen-keypair.ts";
import type { NimbusVault } from "../vault/nimbus-vault.ts";
import type { StepResult } from "./panic-types.ts";

const errText = (e: unknown): string => (e instanceof Error ? e.message : String(e));

/**
 * Step 7: a new `federation` identity secret, used from the next gateway start. Always `done` with
 * count 1 when the write lands (the gateway creates an identity at boot). Whether the old key is
 * still live in memory (step 1 failed) is the caller's to report: this step cannot see it.
 */
export async function rotateIdentityKey(vault: NimbusVault): Promise<StepResult> {
  try {
    await rotateFederationIdentity(vault);
    return { outcome: "done", count: 1 };
  } catch (e) {
    return { outcome: "failed", count: 0, error: `identity key: ${errText(e)}` };
  }
}

/** Step 2's Vault half: a fresh ChatOps channel-hash salt. `nothing_to_do` when none was stored. */
export async function rotateChatopsSalt(vault: NimbusVault): Promise<StepResult> {
  try {
    const existed = await rotateChannelSalt(vault);
    return existed ? { outcome: "done", count: 1 } : { outcome: "nothing_to_do", count: 0 };
  } catch (e) {
    return { outcome: "failed", count: 0, error: `ChatOps salt: ${errText(e)}` };
  }
}

export interface SigningKeyDeps {
  readonly store: PolicyStore;
  readonly gate: PolicyGate;
  readonly nowMs: number;
  /** Test seam: replace one rotation (e.g. to make it throw). */
  readonly rotate?: {
    readonly share?: typeof rotateShareKeypair;
    readonly toolgen?: typeof rotateToolgenKeypair;
    readonly anchor?: typeof rotateAnchorKeypair;
  };
}

/**
 * Step 8: rotate the share, toolgen and policy-anchor pairs, each independently, so one failing
 * never stops the others. `count` is the number of pairs that existed and were replaced (a pair
 * written where none was stored is not a rotation). The anchor pair always rotates when stored, but
 * counts (and `anchorReported` is true) only when this machine governs itself: its pin was its own
 * OLD anchor key (`anchorPinIsOwnKey`, read before the rotation, as the inventory reads it). The
 * result is `failed`, with every error, if any rotation failed; otherwise `done` if any counted pair
 * rotated, else `nothing_to_do`. `shareOldFingerprint` is set whenever the share rotation succeeded
 * and an old public key existed.
 */
export async function rotateSigningKeys(
  vault: NimbusVault,
  deps: SigningKeyDeps,
): Promise<StepResult & { shareOldFingerprint?: string; anchorReported: boolean }> {
  const rotateShare = deps.rotate?.share ?? rotateShareKeypair;
  const rotateToolgen = deps.rotate?.toolgen ?? rotateToolgenKeypair;
  const rotateAnchor = deps.rotate?.anchor ?? rotateAnchorKeypair;
  const errors: string[] = [];
  let count = 0;
  let shareOldFingerprint: string | undefined;
  let anchorReported = false;

  try {
    const { oldFingerprint } = await rotateShare(vault);
    if (oldFingerprint !== null) {
      shareOldFingerprint = oldFingerprint;
      count++;
    }
  } catch (e) {
    errors.push(`share key: ${errText(e)}`);
  }

  try {
    if (await rotateToolgen(vault)) count++;
  } catch (e) {
    errors.push(`generated-tool key: ${errText(e)}`);
  }

  try {
    const governsItself = await anchorPinIsOwnKey(vault, deps.store);
    const anchor = await rotateAnchor({
      vault,
      store: deps.store,
      gate: deps.gate,
      nowMs: deps.nowMs,
    });
    if (anchor.outcome === "done" && governsItself) {
      anchorReported = true;
      count++;
    } else if (anchor.outcome === "failed") {
      errors.push(`policy anchor key: ${anchor.error ?? "failed"}`);
    }
  } catch (e) {
    errors.push(`policy anchor key: ${errText(e)}`);
  }

  const fp = shareOldFingerprint === undefined ? {} : { shareOldFingerprint };
  if (errors.length > 0) {
    return { outcome: "failed", count, error: errors.join("; "), anchorReported, ...fp };
  }
  return { outcome: count > 0 ? "done" : "nothing_to_do", count, anchorReported, ...fp };
}
