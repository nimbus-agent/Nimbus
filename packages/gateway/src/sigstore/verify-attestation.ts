/**
 * Offline verification of a Sigstore bundle against the trusted roots baked into this release. The
 * one module of the gateway that imports `@sigstore/*` (a source pin and D56 hold it). Two callers:
 * the registry's provenance re-check (`extensions/registry/provenance-verify.ts`, I51), which has
 * its own rule for what the certificate must say, and the supply-chain sync, which goes through
 * {@link verifyAttestation} (I70).
 *
 * Nothing here asks the network: a log entry counts because the bundle carries its signed proof.
 * Certificate validity is judged at the signed time, never "now". No function throws; every failure
 * is a fixed reason.
 */
import { bundleFromJSON } from "@sigstore/bundle";
import { ASN1Obj, X509Certificate } from "@sigstore/core";
import { TrustedRoot } from "@sigstore/protobuf-specs";
import { toSignedEntity, toTrustMaterial, Verifier, type VerifierOptions } from "@sigstore/verify";
import { BAKED_SIGSTORE_TRUSTED_ROOTS } from "../extensions/registry/sigstore-trusted-roots.ts";
import { isRepositoryName } from "../supplychain/repository-name.ts";
import { constantTimeStringEqual } from "../util/timing-safe-compare.ts";

export type SigstoreInstance = "public-good" | "github";

/** One baked root and the evidence its bundles must carry. */
export interface RootPolicy {
  readonly instance: SigstoreInstance;
  readonly root: TrustedRoot;
  readonly options: VerifierOptions;
}

export const SLSA_PROVENANCE_V1 = "https://slsa.dev/provenance/v1";
export const PYPI_PUBLISH_V1 = "https://docs.pypi.org/attestations/publish/v1";
export type PredicateType = typeof SLSA_PROVENANCE_V1 | typeof PYPI_PUBLISH_V1;

export const GITHUB_ACTIONS_ISSUER = "https://token.actions.githubusercontent.com";
const IN_TOTO_PAYLOAD_TYPE = "application/vnd.in-toto+json";
const IN_TOTO_STATEMENT_V1 = "https://in-toto.io/Statement/v1";
const GITHUB_HOSTED_BUILDER = "https://github.com/actions/runner/github-hosted";

/** Fulcio certificate extensions (v2, DER UTF8String values). */
const OID = {
  issuer: "1.3.6.1.4.1.57264.1.8",
  buildSignerURI: "1.3.6.1.4.1.57264.1.9",
  runnerEnvironment: "1.3.6.1.4.1.57264.1.11",
  sourceRepositoryURI: "1.3.6.1.4.1.57264.1.12",
  sourceRepositoryDigest: "1.3.6.1.4.1.57264.1.13",
  buildConfigURI: "1.3.6.1.4.1.57264.1.18",
} as const;

/** What the leaf certificate says about the build; a field it lacks is absent. */
export type CertificateIdentity = Readonly<Partial<Record<keyof typeof OID, string>>>;

/** ASN.1 universal tag number of a UTF8String. */
const UTF8_STRING_TAG = 12;

/**
 * Public-good: an embedded SCT, a Rekor entry and a signed time. GitHub's instance has no
 * transparency or CT log; it signs times with its timestamp authority.
 */
const POLICY_BY_INSTANCE: Readonly<Record<SigstoreInstance, VerifierOptions>> = {
  "public-good": { ctlogThreshold: 1, tlogThreshold: 1, timestampThreshold: 1 },
  github: { ctlogThreshold: 0, tlogThreshold: 0, timestampThreshold: 1 },
};

function instanceOf(root: TrustedRoot): SigstoreInstance | undefined {
  const uris = new Set(root.certificateAuthorities.map((c) => c.uri));
  if (uris.size !== 1) return undefined;
  if (uris.has("https://fulcio.sigstore.dev")) return "public-good";
  if (uris.has("fulcio.githubapp.com")) return "github";
  return undefined;
}

/** The baked roots as verification policies (an unrecognised root is dropped, never trusted). */
export function parseTrustedRoots(jsonl: string): RootPolicy[] {
  const out: RootPolicy[] = [];
  for (const line of jsonl.split("\n")) {
    if (line.trim() === "") continue;
    const root = TrustedRoot.fromJSON(JSON.parse(line));
    const instance = instanceOf(root);
    if (instance !== undefined) out.push({ instance, root, options: POLICY_BY_INSTANCE[instance] });
  }
  return out;
}

let bakedPolicies: RootPolicy[] | undefined;

/** The roots baked into this release, parsed once. */
export function bakedRootPolicies(): RootPolicy[] {
  bakedPolicies ??= parseTrustedRoots(BAKED_SIGSTORE_TRUSTED_ROOTS);
  return bakedPolicies;
}

const isObject = (v: unknown): v is Record<string, unknown> =>
  v !== null && typeof v === "object" && !Array.isArray(v);

/** A Fulcio extension's string value, or `undefined` when absent or not a DER UTF8String. */
function fulcioString(cert: X509Certificate, oid: string): string | undefined {
  const ext = cert.extension(oid);
  if (ext === undefined) return undefined;
  try {
    const obj = ASN1Obj.parseBuffer(Buffer.from(ext.value));
    if (!obj.tag.isUniversal() || obj.tag.number !== UTF8_STRING_TAG || obj.tag.constructed) {
      return undefined;
    }
    return obj.value.toString("utf8");
  } catch {
    return undefined;
  }
}

type SigstoreBundle = ReturnType<typeof bundleFromJSON>;

/** The leaf certificate a v0.2/v0.3 bundle carries. */
function leafCertificate(bundle: SigstoreBundle): X509Certificate | undefined {
  const content = bundle.verificationMaterial?.content;
  if (content === undefined) return undefined;
  let raw: Uint8Array | undefined;
  if (content.$case === "certificate") raw = content.certificate.rawBytes;
  else if (content.$case === "x509CertificateChain") {
    raw = content.x509CertificateChain.certificates[0]?.rawBytes;
  }
  return raw === undefined ? undefined : X509Certificate.parse(Buffer.from(raw));
}

function identityOf(bundle: SigstoreBundle): CertificateIdentity {
  const leaf = leafCertificate(bundle);
  if (leaf === undefined) return {};
  const fields = Object.entries(OID).flatMap(([name, oid]) => {
    const value = fulcioString(leaf, oid);
    return value === undefined ? [] : [[name, value] as const];
  });
  return Object.fromEntries(fields);
}

/** The in-toto statement of a DSSE bundle, or `undefined` when it holds anything else. */
function inTotoStatement(bundle: SigstoreBundle): Record<string, unknown> | undefined {
  if (bundle.content.$case !== "dsseEnvelope") return undefined;
  const env = bundle.content.dsseEnvelope;
  if (env.payloadType !== IN_TOTO_PAYLOAD_TYPE) return undefined;
  try {
    const statement: unknown = JSON.parse(Buffer.from(env.payload).toString("utf8"));
    return isObject(statement) ? statement : undefined;
  } catch {
    return undefined;
  }
}

/** The first baked root the bundle verifies against, or `undefined`. */
function verifiedInstance(
  bundle: SigstoreBundle,
  policies: readonly RootPolicy[],
): SigstoreInstance | undefined {
  for (const p of policies) {
    try {
      new Verifier(toTrustMaterial(p.root), p.options).verify(toSignedEntity(bundle));
      return p.instance;
    } catch {
      // Not signed under this root (or not verifiable): try the next one.
    }
  }
  return undefined;
}

export type BundleProblem = "bundle_too_large" | "bundle_malformed" | "signature_unverified";

/** A bundle whose signature, certificate chain and log entry or timestamp verified. */
export interface SignedBundle {
  readonly ok: true;
  readonly instance: SigstoreInstance;
  /** The signed in-toto statement; absent when the bundle signs something else. */
  readonly statement: Record<string, unknown> | undefined;
  readonly identity: CertificateIdentity;
}

/** Verifies who signed `bundleBytes`, and gives back what they signed. It judges neither. */
export function openSignedBundle(input: {
  readonly bundleBytes: Uint8Array;
  readonly maxBundleBytes: number;
  readonly policies?: readonly RootPolicy[] | undefined;
}): SignedBundle | { readonly ok: false; readonly reason: BundleProblem } {
  if (input.bundleBytes.byteLength > input.maxBundleBytes) {
    return { ok: false, reason: "bundle_too_large" };
  }
  try {
    const bundle = bundleFromJSON(JSON.parse(new TextDecoder().decode(input.bundleBytes)));
    const instance = verifiedInstance(bundle, input.policies ?? bakedRootPolicies());
    if (instance === undefined) return { ok: false, reason: "signature_unverified" };
    return {
      ok: true,
      instance,
      statement: inTotoStatement(bundle),
      identity: identityOf(bundle),
    };
  } catch {
    return { ok: false, reason: "bundle_malformed" };
  }
}

export interface SubjectDigest {
  readonly alg: "sha256" | "sha512";
  readonly hex: string;
}

const HEX_LENGTH: Readonly<Record<SubjectDigest["alg"], number>> = { sha256: 64, sha512: 128 };

/** Whether `hex` is a whole digest of `alg`. */
export function isDigest({ alg, hex }: SubjectDigest): boolean {
  return hex.length === HEX_LENGTH[alg] && /^[0-9a-f]+$/i.test(hex);
}

/** Whether `statement` names a subject with exactly this digest under this algorithm. */
export function namesSubject(statement: Record<string, unknown>, digest: SubjectDigest): boolean {
  const subjects = statement["subject"];
  const wanted = digest.hex.toLowerCase();
  return (
    Array.isArray(subjects) &&
    subjects.some((s: unknown) => {
      const digests = isObject(s) ? s["digest"] : undefined;
      const value = isObject(digests) ? digests[digest.alg] : undefined;
      return typeof value === "string" && constantTimeStringEqual(value.toLowerCase(), wanted);
    })
  );
}

export type AttestationReason =
  | "bad_input"
  | BundleProblem
  | "not_in_toto"
  | "other_predicate"
  | "subject_mismatch"
  | "other_issuer"
  | "other_repository";

export type AttestationResult =
  | {
      readonly status: "verified";
      readonly instance: SigstoreInstance;
      /** The bundle carries a verified entry of the public log. GitHub's instance has no log. */
      readonly logged: boolean;
      readonly predicateType: PredicateType;
      readonly commit: string | undefined;
      /** `<path>@<ref>` of the workflow that ran. */
      readonly workflow: string | undefined;
      /** The certificate itself says a GitHub-hosted runner built it, and the statement agrees. */
      readonly hostedRunner: boolean;
    }
  | { readonly status: "unverified"; readonly reason: AttestationReason };

const unverified = (reason: AttestationReason): AttestationResult => ({
  status: "unverified",
  reason,
});

function builderId(statement: Record<string, unknown>): unknown {
  const predicate = statement["predicate"];
  const run = isObject(predicate) ? predicate["runDetails"] : undefined;
  const builder = isObject(run) ? run["builder"] : undefined;
  return isObject(builder) ? builder["id"] : undefined;
}

/**
 * Whether GitHub hosted the runner. The certificate says so, and the workflow cannot write that. The
 * statement must name the same builder: npm names the hosted runner, GitHub's own action the
 * workflow that signed.
 */
function onHostedRunner(
  statement: Record<string, unknown>,
  identity: CertificateIdentity,
): boolean {
  if (identity.runnerEnvironment !== "github-hosted") return false;
  const builder = builderId(statement);
  if (builder === GITHUB_HOSTED_BUILDER) return true;
  return builder !== undefined && builder === identity.buildSignerURI;
}

/** `https://github.com/<repository>/` taken off the certificate's workflow address. */
function workflowOf(uri: string | undefined, repositoryUrl: string): string | undefined {
  const prefix = `${repositoryUrl}/`;
  if (uri?.toLowerCase().startsWith(prefix.toLowerCase()) !== true) return undefined;
  return uri.slice(prefix.length);
}

/** What an attestation must be about. All of it is required: a signature alone only says that
 * somebody signed something. */
export interface AttestationExpectation {
  readonly subject: SubjectDigest;
  /** `owner/name` on github.com. */
  readonly expectRepository: string;
  readonly allowedPredicateTypes: readonly PredicateType[];
}

/** Judges what an already verified bundle says. Pure: {@link verifyAttestation} is its one caller. */
export function judgeSignedBundle(
  { statement, identity, instance }: Omit<SignedBundle, "ok">,
  { subject, expectRepository, allowedPredicateTypes }: AttestationExpectation,
): AttestationResult {
  if (statement?.["_type"] !== IN_TOTO_STATEMENT_V1) return unverified("not_in_toto");
  const predicateType = allowedPredicateTypes.find((t) => t === statement["predicateType"]);
  if (predicateType === undefined) return unverified("other_predicate");
  if (!namesSubject(statement, subject)) return unverified("subject_mismatch");
  if (identity.issuer !== GITHUB_ACTIONS_ISSUER) return unverified("other_issuer");
  const expected = `https://github.com/${expectRepository}`;
  if (identity.sourceRepositoryURI?.toLowerCase() !== expected.toLowerCase()) {
    return unverified("other_repository");
  }
  const commit = identity.sourceRepositoryDigest;
  return {
    status: "verified",
    instance,
    logged: instance === "public-good",
    predicateType,
    commit: commit !== undefined && /^[0-9a-f]{40,64}$/.test(commit) ? commit : undefined,
    workflow: workflowOf(identity.buildConfigURI, expected),
    hostedRunner: onHostedRunner(statement, identity),
  };
}

/**
 * Whether `bundleBytes` is a GitHub Actions attestation, of an allowed kind, for exactly this
 * digest, built from exactly this repository.
 */
export function verifyAttestation(
  input: AttestationExpectation & {
    readonly bundleBytes: Uint8Array;
    readonly maxBundleBytes: number;
    readonly policies?: readonly RootPolicy[] | undefined;
  },
): AttestationResult {
  if (!isDigest(input.subject) || !isRepositoryName(input.expectRepository)) {
    return unverified("bad_input");
  }
  const opened = openSignedBundle(input);
  return opened.ok ? judgeSignedBundle(opened, input) : unverified(opened.reason);
}
