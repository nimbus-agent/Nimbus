/**
 * `verifyAttestation` over real public attestations (recorded 2026-12-22): npm's `@sigstore/core`
 * 4.0.2, PyPI's `sampleproject` 4.0.0 and GitHub's `cli/cli` v2.105.0. On a runtime that cannot
 * verify ECDSA (Bun before 1.4) every one reads `signature_unverified`, and the tests assert that.
 */
import { describe, expect, test } from "bun:test";
import { generateKeyPairSync, sign, verify } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { sigstoreBundleOf } from "../supplychain/pep740.ts";
import { decodeSnappy } from "../supplychain/snappy.ts";
import {
  type AttestationExpectation,
  type AttestationReason,
  type AttestationResult,
  judgeSignedBundle,
  PYPI_PUBLISH_V1,
  type SignedBundle,
  SLSA_PROVENANCE_V1,
  verifyAttestation,
} from "./verify-attestation.ts";

type Json = Record<string, unknown>;

const FIXTURES = join(import.meta.dir, "__fixtures__");
const json = <T>(name: string): T => JSON.parse(readFileSync(join(FIXTURES, name), "utf8")) as T;
const bytes = (value: unknown): Uint8Array =>
  new TextEncoder().encode(typeof value === "string" ? value : JSON.stringify(value));

function ecDefaultDigestWorks(): boolean {
  const { publicKey, privateKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
  const data = Buffer.from("probe");
  try {
    return verify(null, data, publicKey, sign("sha256", data, privateKey));
  } catch {
    return false;
  }
}
const CAPABLE = ecDefaultDigestWorks();

const npmBundle = json<{ attestations: { predicateType: string; bundle: Json }[] }>(
  "npm-core.attestations.json",
).attestations.find((a) => a.predicateType === SLSA_PROVENANCE_V1)?.bundle;
const npmVersion = json<{ dist: { integrity: string } }>("npm-core.version.json");
const npmHex = Buffer.from(npmVersion.dist.integrity.slice("sha512-".length), "base64").toString(
  "hex",
);
const pypi = json<{ attestation_bundles: { attestations: Json[] }[] }>(
  "pypi-sampleproject.provenance.json",
).attestation_bundles[0]?.attestations[0];
const pypiFiles = json<{ urls: { filename: string; digests: { sha256: string } }[] }>(
  "pypi-sampleproject.version.json",
).urls;
const snappy = readFileSync(join(FIXTURES, "gh-cli-slsa.json.sz"));

interface Sample extends AttestationExpectation {
  readonly bundleBytes: Uint8Array;
}

const npm: Sample = {
  bundleBytes: bytes(npmBundle),
  subject: { alg: "sha512", hex: npmHex },
  expectRepository: "sigstore/sigstore-js",
  allowedPredicateTypes: [SLSA_PROVENANCE_V1],
};
const github: Sample = {
  bundleBytes: decodeSnappy(snappy, 1_000_000),
  subject: {
    alg: "sha256",
    hex: "79e7ab5db738c48777b696e374f8b428f0647debfb424f44d2f426370407fe2f",
  },
  expectRepository: "cli/cli",
  allowedPredicateTypes: [SLSA_PROVENANCE_V1],
};
const check = (sample: Sample, change: Partial<Sample> = {}) =>
  verifyAttestation({ ...sample, maxBundleBytes: 1_000_000, ...change });
const refused = (reason: AttestationReason): AttestationResult => ({
  status: "unverified",
  reason: CAPABLE ? reason : "signature_unverified",
});

describe("verifyAttestation over real bundles", () => {
  test("npm: a verified, logged build from a GitHub-hosted runner", () => {
    const result = check(npm);
    if (!CAPABLE) return expect(result).toEqual(refused("signature_unverified"));
    expect(result).toMatchObject({
      status: "verified",
      instance: "public-good",
      logged: true,
      predicateType: SLSA_PROVENANCE_V1,
      hostedRunner: true,
      commit: expect.stringMatching(/^[0-9a-f]{40}$/),
      workflow: expect.stringMatching(/^\.github\/workflows\/.+@refs\//),
    });
  });

  test("GitHub: the Snappy bundle of a release file", () => {
    expect(check(github)).toMatchObject(
      CAPABLE
        ? {
            status: "verified",
            logged: true,
            hostedRunner: true,
            commit: "e1219499a578b69e3437adaa31cd60614e23c802",
          }
        : refused("signature_unverified"),
    );
  });

  test("PyPI: a PEP 740 object, mapped to a bundle, verifies for one of the two files", () => {
    const bundleBytes = bytes(sigstoreBundleOf(pypi));
    const results = pypiFiles.map((f) =>
      check(npm, {
        bundleBytes,
        subject: { alg: "sha256", hex: f.digests.sha256 },
        expectRepository: "pypa/sampleproject",
        allowedPredicateTypes: [PYPI_PUBLISH_V1, SLSA_PROVENANCE_V1],
      }),
    );
    const outcomes = results.map((r): string =>
      r.status === "verified" ? r.predicateType : r.reason,
    );
    const expected = CAPABLE
      ? [PYPI_PUBLISH_V1, "subject_mismatch"]
      : ["signature_unverified", "signature_unverified"];
    expect(outcomes.sort()).toEqual(expected.sort());
  });

  test("the repository compares without case, and only as a whole", () => {
    expect(check(npm, { expectRepository: "Sigstore/Sigstore-JS" }).status).toBe(
      CAPABLE ? "verified" : "unverified",
    );
    for (const expectRepository of ["sigstore/sigstore", "sigstore/sigstore-js2", "sigstor/e"]) {
      expect(check(npm, { expectRepository })).toEqual(refused("other_repository"));
    }
  });

  test("another digest, algorithm or predicate is not this attestation", () => {
    const other = `${npmHex.slice(0, -1)}${npmHex.endsWith("0") ? "1" : "0"}`;
    expect(check(npm, { subject: { alg: "sha512", hex: other } })).toEqual(
      refused("subject_mismatch"),
    );
    expect(check(npm, { subject: { alg: "sha256", hex: npmHex.slice(0, 64) } })).toEqual(
      refused("subject_mismatch"),
    );
    expect(check(npm, { allowedPredicateTypes: [PYPI_PUBLISH_V1] })).toEqual(
      refused("other_predicate"),
    );
  });

  test("a changed payload, or no log entry, is not verified", () => {
    const changed = (edit: (bundle: Json) => void): Uint8Array => {
      const copy = structuredClone(npmBundle) as Json;
      edit(copy);
      return bytes(copy);
    };
    const envelope = (b: Json) => b["dsseEnvelope"] as { payload: string };
    const payload = changed((b) => {
      const text = Buffer.from(envelope(b).payload, "base64").toString("utf8");
      envelope(b).payload = Buffer.from(text.replaceAll("sigstore-js", "sigstore-jz")).toString(
        "base64",
      );
    });
    const unlogged = changed((b) => {
      (b["verificationMaterial"] as Json)["tlogEntries"] = [];
    });
    for (const bundleBytes of [payload, unlogged]) {
      const result = check(npm, { bundleBytes });
      expect(result.status).toBe("unverified");
      expect(["signature_unverified", "bundle_malformed"]).toContain(
        result.status === "unverified" ? result.reason : "",
      );
    }
  });

  test("a v0.2 bundle that carries a certificate chain keeps its build identity", () => {
    const chained = structuredClone(npmBundle) as Json;
    const material = chained["verificationMaterial"] as Json;
    chained["mediaType"] = "application/vnd.dev.sigstore.bundle+json;version=0.2";
    material["x509CertificateChain"] = { certificates: [material["certificate"]] };
    delete material["certificate"];
    expect(check(npm, { bundleBytes: bytes(chained) })).toEqual(check(npm));
  });

  test("bad input and bad bundles have their own reasons", () => {
    const reason = (change: Partial<Sample>) => {
      const result = check(npm, change);
      return result.status === "unverified" ? result.reason : "verified";
    };
    expect(reason({ subject: { alg: "sha512", hex: npmHex.slice(2) } })).toBe("bad_input");
    expect(reason({ subject: { alg: "sha512", hex: `zz${npmHex.slice(2)}` } })).toBe("bad_input");
    for (const expectRepository of ["", "a", "a/b/c", "a/..", "https://github.com/a/b", "a/b?x"]) {
      expect(reason({ expectRepository })).toBe("bad_input");
    }
    expect(reason({ bundleBytes: bytes("{") })).toBe("bundle_malformed");
    expect(reason({ bundleBytes: bytes("{}") })).toBe("bundle_malformed");
    expect(verifyAttestation({ ...npm, maxBundleBytes: 100 })).toEqual({
      status: "unverified",
      reason: "bundle_too_large",
    });
  });
});

describe("judging what a verified bundle says", () => {
  const HOSTED = "https://github.com/actions/runner/github-hosted";
  const hex = "ab".repeat(32);
  const expectation: AttestationExpectation = {
    subject: { alg: "sha256", hex },
    expectRepository: "acme/api",
    allowedPredicateTypes: [SLSA_PROVENANCE_V1],
  };
  const signed = (
    identity: Partial<SignedBundle["identity"]> = {},
    statement: Json = {},
    instance: SignedBundle["instance"] = "public-good",
  ): Omit<SignedBundle, "ok"> => ({
    instance,
    identity: {
      issuer: "https://token.actions.githubusercontent.com",
      sourceRepositoryURI: "https://github.com/acme/api",
      sourceRepositoryDigest: "c".repeat(40),
      buildConfigURI: "https://github.com/acme/api/.github/workflows/r.yml@refs/tags/v1",
      runnerEnvironment: "github-hosted",
      ...identity,
    },
    statement: {
      _type: "https://in-toto.io/Statement/v1",
      predicateType: SLSA_PROVENANCE_V1,
      subject: [{ name: "a.zip", digest: { sha256: hex } }],
      predicate: { runDetails: { builder: { id: HOSTED } } },
      ...statement,
    },
  });
  const judge = (bundle: Omit<SignedBundle, "ok">) => judgeSignedBundle(bundle, expectation);

  test("GitHub's own instance verifies, and is never called logged", () => {
    expect(judge(signed({}, {}, "github"))).toMatchObject({ status: "verified", logged: false });
    expect(judge(signed())).toMatchObject({
      logged: true,
      workflow: ".github/workflows/r.yml@refs/tags/v1",
    });
  });

  test("a hosted runner needs both the certificate and the statement to say so", () => {
    expect(judge(signed())).toMatchObject({ hostedRunner: true });
    expect(judge(signed({ runnerEnvironment: "self-hosted" }))).toMatchObject({
      status: "verified",
      hostedRunner: false,
    });
    expect(judge(signed({}, { predicate: {} }))).toMatchObject({ hostedRunner: false });
    const signer = "https://github.com/acme/ci/.github/workflows/build.yml@refs/heads/main";
    const byWorkflow = { predicate: { runDetails: { builder: { id: signer } } } };
    expect(judge(signed({ buildSignerURI: signer }, byWorkflow))).toMatchObject({
      hostedRunner: true,
    });
    expect(judge(signed({}, byWorkflow))).toMatchObject({ hostedRunner: false });
  });

  test("another issuer, repository or statement type is refused", () => {
    const reasonOf = (bundle: Omit<SignedBundle, "ok">) => {
      const result = judge(bundle);
      return result.status === "unverified" ? result.reason : "verified";
    };
    expect(reasonOf(signed({ issuer: "https://gitlab.com" }))).toBe("other_issuer");
    for (const sourceRepositoryURI of [
      "https://github.com/acme/api-x",
      "https://github.com/acme/api/",
      "https://github.com:443/acme/api",
      "https://github.com/acme/api?x",
      "http://github.com/acme/api",
    ]) {
      expect(reasonOf(signed({ sourceRepositoryURI }))).toBe("other_repository");
    }
    expect(reasonOf(signed({}, { _type: "https://in-toto.io/Statement/v0.1" }))).toBe(
      "not_in_toto",
    );
    expect(reasonOf(signed({}, { subject: "a.zip" }))).toBe("subject_mismatch");
  });

  test("a commit or workflow that is not what it should be is left out", () => {
    expect(
      judge(signed({ sourceRepositoryDigest: "HEAD", buildConfigURI: "https://evil.example/x" })),
    ).toMatchObject({ status: "verified", commit: undefined, workflow: undefined });
  });
});
