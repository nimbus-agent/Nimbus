import { expect, test } from "bun:test";
import { sigstoreBundleOf } from "./pep740.ts";

const good = {
  version: 1,
  envelope: { statement: "cGF5bG9hZA==", signature: "c2ln" },
  verification_material: { certificate: "Y2VydA==", transparency_entries: [{ logIndex: "1" }] },
};

test("each part of PyPI's object goes to its place in a bundle", () => {
  expect(JSON.parse(sigstoreBundleOf(good) ?? "null")).toEqual({
    mediaType: "application/vnd.dev.sigstore.bundle.v0.3+json",
    verificationMaterial: {
      certificate: { rawBytes: "Y2VydA==" },
      tlogEntries: [{ logIndex: "1" }],
    },
    dsseEnvelope: {
      payload: "cGF5bG9hZA==",
      payloadType: "application/vnd.in-toto+json",
      signatures: [{ sig: "c2ln", keyid: "" }],
    },
  });
});

const { envelope, verification_material: material } = good;
test.each([
  ["no object", [good]],
  ["another version", { ...good, version: 2 }],
  ["no envelope", { ...good, envelope: null }],
  ["no material", { ...good, verification_material: "x" }],
  ["no statement", { ...good, envelope: { ...envelope, statement: 1 } }],
  ["no signature", { ...good, envelope: { ...envelope, signature: undefined } }],
  ["no certificate", { ...good, verification_material: { ...material, certificate: null } }],
  ["no log entries", { ...good, verification_material: { ...material, transparency_entries: {} } }],
])("%s is not a bundle", (_what, attestation) => {
  expect(sigstoreBundleOf(attestation)).toBeUndefined();
});
