import { decodeBase64 } from "../util/base64.ts";
import type { PolicyStore } from "./policy-store.ts";

/** The error `trustAnchorPubkey` throws for re-pinning the frozen key itself. */
export const SAME_KEY_WHILE_FROZEN = "same_key_while_frozen";

/**
 * Manually pin an org policy pubkey (the `nimbus policy trust` fallback). A re-pin clears a freeze,
 * so re-pinning the SAME key that is frozen is refused (`same_key_while_frozen`): it would silently
 * trust again the key the owner froze. Unfreezing takes the anchor's NEW key.
 */
export function trustAnchorPubkey(store: PolicyStore, pubkeyB64: string, nowMs: number): void {
  let bytes: Uint8Array;
  try {
    bytes = decodeBase64(pubkeyB64);
  } catch {
    throw new Error("policy trust: pubkey is not valid base64");
  }
  if (bytes.length !== 32) {
    throw new Error("policy trust: Ed25519 pubkey must be 32 bytes");
  }
  if (store.isFrozen() && store.getAnchorPubkey() === pubkeyB64) {
    throw new Error(
      `${SAME_KEY_WHILE_FROZEN}: policy trust: this key is the frozen anchor key; pin the anchor's new key to unfreeze`,
    );
  }
  store.pinAnchorPubkey(pubkeyB64, "manual", nowMs);
}
