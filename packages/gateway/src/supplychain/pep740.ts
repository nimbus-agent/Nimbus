/**
 * PyPI's attestation object (PEP 740) as a Sigstore v0.3 bundle. The two carry the same parts under
 * different names; nothing is judged here, so a wrong part fails later, at the signature.
 */

const isObject = (v: unknown): v is Record<string, unknown> =>
  v !== null && typeof v === "object" && !Array.isArray(v);

/** The bundle's JSON, or undefined when `attestation` is not a version 1 object. */
export function sigstoreBundleOf(attestation: unknown): string | undefined {
  if (!isObject(attestation) || attestation["version"] !== 1) return undefined;
  const { envelope, verification_material: material } = attestation;
  if (!isObject(envelope) || !isObject(material)) return undefined;
  const { statement, signature } = envelope;
  const { certificate, transparency_entries: entries } = material;
  if (typeof statement !== "string" || typeof signature !== "string") return undefined;
  if (typeof certificate !== "string" || !Array.isArray(entries)) return undefined;
  return JSON.stringify({
    mediaType: "application/vnd.dev.sigstore.bundle.v0.3+json",
    verificationMaterial: { certificate: { rawBytes: certificate }, tlogEntries: entries },
    dsseEnvelope: {
      payload: statement,
      payloadType: "application/vnd.in-toto+json",
      signatures: [{ sig: signature, keyid: "" }],
    },
  });
}
