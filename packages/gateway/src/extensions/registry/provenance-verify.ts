/**
 * Offline re-verification of a registry version's build provenance (S4 carried-in row; owner
 * rulings OR-PROV-1 to OR-PROV-5). The registry's sign job verified the attestation with `gh` and
 * published its Sigstore bundle beside the package, pinned by the signed index. Here the client
 * checks that bundle itself, with no network, against the Sigstore trusted roots baked into this
 * release (public-good and GitHub's instance), and reads the identity from the Fulcio certificate.
 *
 * The result is EVIDENCE for the owner, never a decision (OR-PROV-2, the I51 rule): it changes one
 * line of the install approval and nothing else. It never throws: every failure is a fixed reason.
 *
 * Steps, in order: size and parse; signature, certificate chain, transparency log or timestamp
 * against each baked root (certificate validity is judged at the signed time, never "now"); the
 * DSSE statement is SLSA v1 build provenance whose subject names the package's sha256; the leaf
 * certificate's Fulcio extensions name the GitHub Actions issuer and the repository, commit,
 * workflow and runner the signed index records (the same rule the sign job applied to `gh`'s
 * output, `provenanceFromGhVerify`).
 *
 * The signature half is `sigstore/verify-attestation.ts`, the only module that imports `@sigstore/*`.
 */

import {
  MAX_PROVENANCE_BUNDLE_BYTES,
  provenanceFromGhVerify,
  type VersionProvenance,
} from "@nimbus-dev/registry-format";
import {
  type BundleProblem,
  type CertificateIdentity,
  GITHUB_ACTIONS_ISSUER,
  namesSubject,
  openSignedBundle,
  type RootPolicy,
  type SigstoreInstance,
  SLSA_PROVENANCE_V1,
} from "../../sigstore/verify-attestation.ts";

/** Why a bundle was not re-verified. Fixed codes: the owner sees a fixed sentence for each. */
export type ProvenanceRecheckReason =
  | "bundle_unavailable"
  | "bundle_hash_mismatch"
  | BundleProblem
  | "not_build_provenance"
  | "subject_mismatch"
  | "identity_mismatch";

export type ProvenanceRecheck =
  | { readonly status: "verified"; readonly instance: SigstoreInstance }
  | { readonly status: "unverified"; readonly reason: ProvenanceRecheckReason };

const unverified = (reason: ProvenanceRecheckReason): ProvenanceRecheck => ({
  status: "unverified",
  reason,
});

/** Whether the leaf names the same build the signed index records (`expected`). */
function identityMatches(identity: CertificateIdentity, expected: VersionProvenance): boolean {
  if (identity.issuer !== GITHUB_ACTIONS_ISSUER) return false;
  // The certificate's fields, in the shape `gh` reports them, through the sign job's own rule.
  const { sourceRepositoryURI, sourceRepositoryDigest, buildConfigURI, runnerEnvironment } =
    identity;
  const fromCert = provenanceFromGhVerify(
    [
      {
        verificationResult: {
          statement: { predicateType: SLSA_PROVENANCE_V1 },
          signature: {
            certificate: {
              sourceRepositoryURI,
              sourceRepositoryDigest,
              buildConfigURI,
              runnerEnvironment,
            },
          },
        },
      },
    ],
    expected.sourceRepository,
    expected.verifiedAt,
  );
  if (!fromCert.ok) return false;
  const p = fromCert.provenance;
  return (
    p.sourceRepository.toLowerCase() === expected.sourceRepository.toLowerCase() &&
    p.commit === expected.commit &&
    p.workflow === expected.workflow &&
    p.runner === expected.runner
  );
}

/**
 * Re-verifies `bundleBytes` (already hash-checked against the signed index by the caller) as the
 * build provenance of the package whose sha256 is `packageSha256`, recorded as `expected`.
 */
export function verifyProvenanceBundle(input: {
  readonly bundleBytes: Uint8Array;
  readonly packageSha256: string;
  readonly expected: VersionProvenance;
  readonly policies?: readonly RootPolicy[];
}): ProvenanceRecheck {
  try {
    const opened = openSignedBundle({ ...input, maxBundleBytes: MAX_PROVENANCE_BUNDLE_BYTES });
    if (!opened.ok) return unverified(opened.reason);
    const { statement, identity, instance } = opened;
    if (statement?.["predicateType"] !== SLSA_PROVENANCE_V1) {
      return unverified("not_build_provenance");
    }
    if (!namesSubject(statement, { alg: "sha256", hex: input.packageSha256 })) {
      return unverified("subject_mismatch");
    }
    if (!identityMatches(identity, input.expected)) return unverified("identity_mismatch");
    return { status: "verified", instance };
  } catch {
    return unverified("bundle_malformed");
  }
}

/** The fixed sentence for an unverified re-check. */
export function recheckReasonText(reason: ProvenanceRecheckReason): string {
  switch (reason) {
    case "bundle_unavailable":
      return "the attestation could not be fetched";
    case "bundle_too_large":
      return "the attestation is too large";
    case "bundle_hash_mismatch":
      return "the attestation does not match the signed index";
    case "bundle_malformed":
      return "the attestation is malformed";
    case "signature_unverified":
      return "its signature does not verify against the Sigstore roots in this Nimbus release";
    case "not_build_provenance":
      return "it is not a build provenance attestation";
    case "subject_mismatch":
      return "it does not name this package";
    case "identity_mismatch":
      return "its certificate names a different build";
  }
}
