/** What npm and PyPI say about who built one published version. */
import { createHash } from "node:crypto";
import { BAKED_SIGSTORE_TRUSTED_ROOTS } from "../extensions/registry/sigstore-trusted-roots.ts";
import {
  type AttestationReason,
  type PredicateType,
  PYPI_PUBLISH_V1,
  SLSA_PROVENANCE_V1,
  type SubjectDigest,
  verifyAttestation,
} from "../sigstore/verify-attestation.ts";
import { inOrder } from "../util/in-order.ts";
import { BUNDLE_MAX_BYTES, parseJson, type Reply, type SupplyChainClient } from "./fetch.ts";
import { AnswerGap, GAPS } from "./gaps.ts";
import { field, type Json, listed, text } from "./json-read.ts";
import { type RegistryQuestion, registryQuestion } from "./package-url.ts";
import { sigstoreBundleOf } from "./pep740.ts";
import { githubRepositoryOf } from "./repository-name.ts";
import type { SupplyChainStore } from "./store.ts";
import type { PackageEvidence } from "./types.ts";

const VERSIONS_PER_RUN = 200;
const WHEELS_MAX = 4;
/** Every version of it; an older one than v1 is there, and is not checked here. */
const SLSA_PROVENANCE = "https://slsa.dev/provenance/";
const INTEGRITY_TYPE = "application/vnd.pypi.integrity.v1+json";

/** A failure judged with older roots is judged again once a release brings newer ones. */
export const ROOTS_VERSION = createHash("sha256")
  .update(BAKED_SIGSTORE_TRUSTED_ROOTS)
  .digest("hex")
  .slice(0, 16);

type Asked = Extract<RegistryQuestion, { kind: "ask" }>;
type Reason =
  | AttestationReason
  | "not_logged"
  | "no_repository"
  | "bad_integrity"
  | "other_publisher"
  | "repositories_differ"
  | "not_found"
  | "unreadable";

const evidence = (
  state: PackageEvidence["state"],
  rest: Partial<PackageEvidence> & { readonly reason?: Reason } = {},
): PackageEvidence => ({
  state,
  reason: null,
  repository: null,
  filesAsked: 0,
  filesTotal: 0,
  ...rest,
});

/** Undefined when the bundle proves the build; otherwise why it does not. */
function problemOf(
  bundle: string,
  subject: SubjectDigest,
  expectRepository: string,
  allowedPredicateTypes: readonly PredicateType[],
): Reason | undefined {
  const result = verifyAttestation({
    bundleBytes: new TextEncoder().encode(bundle),
    maxBundleBytes: BUNDLE_MAX_BYTES,
    subject,
    expectRepository,
    allowedPredicateTypes,
  });
  if (result.status === "unverified") return result.reason;
  return result.logged ? undefined : "not_logged";
}

const replyJson = (reply: Reply, from: string): unknown => {
  if (reply.status !== 200) throw new AnswerGap(GAPS.status(from, reply.status));
  return parseJson(reply.body, from);
};

/** The one sha512 of `dist.integrity`; anything else, two of them included, is undefined. */
function sha512Of(integrity: unknown): SubjectDigest | undefined {
  const encoded = /^sha512-([A-Za-z0-9+/]{86}==)$/.exec(String(integrity).trim())?.[1];
  if (encoded === undefined) return undefined;
  return { alg: "sha512", hex: Buffer.from(encoded, "base64").toString("hex") };
}

async function npmEvidence(client: SupplyChainClient, asked: Asked): Promise<PackageEvidence> {
  const name = asked.name.replaceAll("/", "%2f");
  const version = encodeURIComponent(asked.version);
  const reply = await client.registry("npm", `/${name}/${version}`);
  if (reply.status === 404) return evidence("not_covered", { reason: "not_found" });
  const published = replyJson(reply, "npm");
  const stated = field(published, "repository", "url") ?? field(published, "repository");
  const repository = githubRepositoryOf(text(stated) ?? "") ?? null;
  const files = { repository, filesAsked: 1, filesTotal: 1 };
  if (field(published, "dist", "attestations") === undefined) return evidence("none", files);

  const reported = await client.registry("npm", `/-/npm/v1/attestations/${name}@${version}`);
  if (reported.status === 404) return evidence("none", files);
  // npm signs every publish itself; that says nothing of who built it, so only provenance counts.
  const provenance = listed(field(replyJson(reported, "npm"), "attestations"), "npm").filter(
    (a) => text(a["predicateType"])?.startsWith(SLSA_PROVENANCE) === true,
  );
  if (provenance.length === 0) return evidence("none", files);
  const bundle = provenance.find((a) => a["predicateType"] === SLSA_PROVENANCE_V1)?.["bundle"];
  if (bundle === undefined) return evidence("unverified", { ...files, reason: "other_predicate" });
  if (repository === null) return evidence("unverified", { ...files, reason: "no_repository" });
  const subject = sha512Of(field(published, "dist", "integrity"));
  if (subject === undefined) return evidence("unverified", { ...files, reason: "bad_integrity" });
  const reason = problemOf(JSON.stringify(bundle), subject, repository, [SLSA_PROVENANCE_V1]);
  return reason === undefined
    ? evidence("attested", files)
    : evidence("unverified", { ...files, reason });
}

type FileAnswer =
  | { readonly kind: "withheld" }
  | { readonly kind: "none" }
  | { readonly kind: "attested"; readonly repository: string }
  | { readonly kind: "failed"; readonly reason: Reason; readonly repository: string | null };

function judgePypiFile(provenance: unknown, hex: string): FileAnswer {
  let failure: FileAnswer = { kind: "none" };
  for (const group of listed(field(provenance, "attestation_bundles"), "PyPI")) {
    const repository =
      field(group, "publisher", "kind") === "GitHub"
        ? githubRepositoryOf(text(field(group, "publisher", "repository")) ?? "")
        : undefined;
    for (const attestation of listed(group["attestations"], "PyPI")) {
      if (repository === undefined) {
        failure = { kind: "failed", reason: "other_publisher", repository: null };
        continue;
      }
      const bundle = sigstoreBundleOf(attestation);
      const reason =
        bundle === undefined
          ? "bundle_malformed"
          : problemOf(bundle, { alg: "sha256", hex }, repository, [
              PYPI_PUBLISH_V1,
              SLSA_PROVENANCE_V1,
            ]);
      if (reason === undefined) return { kind: "attested", repository };
      failure = { kind: "failed", reason, repository };
    }
  }
  return failure;
}

/** One answer for the version out of the answers for its files: the worst one decides. */
function versionEvidence(answers: readonly FileAnswer[], filesTotal: number): PackageEvidence {
  const files = { filesAsked: answers.length, filesTotal };
  const failed = answers.find((a) => a.kind === "failed");
  if (failed !== undefined) {
    return evidence("unverified", {
      ...files,
      reason: failed.reason,
      repository: failed.repository,
    });
  }
  const named = answers.flatMap((a) => (a.kind === "attested" ? [a.repository] : []));
  const repository = named[0] ?? null;
  if (new Set(named.map((r) => r.toLowerCase())).size > 1) {
    return evidence("unverified", { ...files, reason: "repositories_differ" });
  }
  if (named.length < answers.length) return evidence("none", { ...files, repository });
  return evidence(answers.length < filesTotal ? "partial" : "attested", { ...files, repository });
}

/** Undefined when PyPI has its provenance switched off for now: nothing is known, so nothing is stored. */
async function pypiEvidence(
  client: SupplyChainClient,
  asked: Asked,
): Promise<PackageEvidence | undefined> {
  const { name } = asked;
  const version = encodeURIComponent(asked.version);
  const reply = await client.registry("pypi", `/pypi/${name}/${version}/json`);
  if (reply.status === 404) return evidence("not_covered", { reason: "not_found" });
  const files = listed(field(replyJson(reply, "PyPI"), "urls"), "PyPI").flatMap((f: Json) => {
    const filename = text(f["filename"]);
    const sha256 = text(field(f, "digests", "sha256"));
    return filename === null || sha256 === null
      ? []
      : [{ filename, sha256, type: f["packagetype"] }];
  });
  const sources = files.filter((f) => f.type === "sdist");
  const wheels = files.filter((f) => f.type === "bdist_wheel");
  if (sources.length + wheels.length === 0) return evidence("not_covered");
  const answers = await inOrder(
    [...sources.slice(0, 1), ...wheels.slice(0, WHEELS_MAX)],
    async ({ filename, sha256 }): Promise<FileAnswer> => {
      const path = `/integrity/${name}/${version}/${encodeURIComponent(filename)}/provenance`;
      const provenance = await client.registry("pypi", path, INTEGRITY_TYPE);
      if (provenance.status === 404) return { kind: "none" };
      if (provenance.status === 403) return { kind: "withheld" };
      return judgePypiFile(replyJson(provenance, "PyPI"), sha256);
    },
  );
  if (answers.some((a) => a.kind === "withheld")) return undefined;
  return versionEvidence(answers, sources.length + wheels.length);
}

/** Asks about the versions with no answer yet, up to the run's cap. Returns how many wait. */
export async function readRegistries(
  deps: {
    readonly client: SupplyChainClient;
    readonly store: SupplyChainStore;
    readonly now: () => number;
  },
  known: { readonly privatePackages: readonly string[]; readonly repos: readonly string[] },
): Promise<number> {
  const { client, store, now } = deps;
  const questions = store.packagesToAsk(ROOTS_VERSION, now()).flatMap((purl) => {
    const question = registryQuestion(purl, known);
    return question.kind === "ask" ? [{ purl, question }] : [];
  });
  let asked = 0;
  let left = 0;
  let pypiOff = false;
  await inOrder(questions, async ({ purl, question }) => {
    const { type } = question;
    if (asked === VERSIONS_PER_RUN || (pypiOff && type === "pypi")) {
      left += 1;
      return;
    }
    asked += 1;
    try {
      const answer = await (type === "npm" ? npmEvidence : pypiEvidence)(client, question);
      if (answer !== undefined) {
        store.saveEvidence(purl, answer, ROOTS_VERSION, now());
        return;
      }
      // PyPI switches it off for every package at once: the rest of the run is npm's.
      pypiOff = true;
    } catch (e) {
      // One package with an answer that cannot be read must not keep the rest from being asked.
      if (!(e instanceof AnswerGap)) throw e;
      store.saveUnreadable(purl, ROOTS_VERSION, now());
    }
    left += 1;
  });
  return left;
}
