import type { buildIdentityBoot } from "../../identity/identity-boot.ts";
import { isOperatorValid } from "../../identity/verifier.ts";

/**
 * Whether the operator is valid now, for a gate wired before identity boots: false until the
 * holder carries a booted store and issuer.
 */
export function isBootedOperatorValid(
  ref: ReturnType<typeof buildIdentityBoot> | undefined,
): boolean {
  const store = ref?.store;
  const issuer = ref?.issuer;
  if (store === undefined || issuer === undefined) return false; // unbooted -> invalid
  return isOperatorValid(store, issuer, Date.now(), ref?.graceSeconds ?? 0);
}
