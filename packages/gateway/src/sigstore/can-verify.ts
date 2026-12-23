/**
 * Whether this build can verify signatures at all. Some Bun versions could not verify ECDSA
 * (oven-sh/bun#40559), and there every good attestation would read as a bad one. The bundle is a
 * real, public one: the build provenance of npm's `@sigstore/core` 4.0.2.
 */
import bundle from "./can-verify-bundle.json" with { type: "json" };
import { SLSA_PROVENANCE_V1, verifyAttestation } from "./verify-attestation.ts";

const SHA512 =
  "c1fe965197b3b56e2352a0aa168a1fafd91c20a6c38e18085359dd75b6fc1fb230ba0dfabce26472f4b9ffa8a79a38e52ea82c1e21e47d8874b72d1640d0554c";

let answer: boolean | undefined;

export function canVerifySignatures(): boolean {
  answer ??=
    verifyAttestation({
      bundleBytes: new TextEncoder().encode(JSON.stringify(bundle)),
      maxBundleBytes: 100_000,
      subject: { alg: "sha512", hex: SHA512 },
      expectRepository: "sigstore/sigstore-js",
      allowedPredicateTypes: [SLSA_PROVENANCE_V1],
    }).status === "verified";
  return answer;
}
