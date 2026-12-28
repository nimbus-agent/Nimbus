/** What the supply-chain sync asks npm and PyPI, and what it makes of the answers (I70). */
import { afterEach, describe, expect, test } from "bun:test";
import { unplantForTest } from "../honeytoken/testing/planted.test-helpers.ts";
import { GAPS } from "./gaps.ts";
import { ROOTS_VERSION } from "./registry-step.ts";
import { readRepoStates, supplyChainStore } from "./store.ts";
import {
  change,
  type Harness,
  harness,
  NPM_PURL,
  PYPI_PURL,
  recordedJson,
  reply,
  sbomPackage,
  URLS,
} from "./testing/supply-chain-sync.test-helpers.ts";

let open: Harness[] = [];
const start = (...args: Parameters<typeof harness>): Harness => {
  const h = harness(...args);
  open.push(h);
  return h;
};
afterEach(() => {
  for (const h of open) h.db.close();
  open = [];
  unplantForTest();
});

const gapOf = (h: Harness, step: string): string | null | undefined =>
  readRepoStates(h.db)[0]?.steps[step as "release"]?.gap;
const evidenceOf = (h: Harness, purl: string) =>
  h.rows<{ state: string; reason: string | null; repository: string | null }>(
    `SELECT state, reason, repository, files_asked, files_total FROM package_evidence WHERE purl = '${purl}'`,
  )[0];

describe("what npm and PyPI answer", () => {
  const npmVersion = recordedJson<{ dist: Record<string, unknown> }>("npm-core.version.json");
  const npmList = recordedJson<{ attestations: { predicateType: string }[] }>(
    "npm-core.attestations.json",
  );
  const run = async (answers: Harness["answers"], purl: string) => {
    const h = start();
    Object.assign(h.answers, answers);
    await h.sync();
    return evidenceOf(h, purl);
  };

  test("npm's own signature is not the publisher's", async () => {
    const onlyPublish = npmList.attestations.filter((a) => !a.predicateType.includes("slsa"));
    expect(onlyPublish).toHaveLength(1);
    expect(
      await run({ [URLS.npmAttestations]: reply({ attestations: onlyPublish }) }, NPM_PURL),
    ).toMatchObject({ state: "none", repository: "sigstore/sigstore-js" });
  });

  test("npm: another repository, none, or a digest that is not one sha512", async () => {
    const version = (more: object) => ({ [URLS.npm]: reply({ ...npmVersion, ...more }) });
    expect(await run(version({ repository: "acme/web" }), NPM_PURL)).toMatchObject({
      state: "unverified",
      reason: "other_repository",
      repository: "acme/web",
    });
    expect(await run(version({ repository: undefined }), NPM_PURL)).toMatchObject({
      state: "unverified",
      reason: "no_repository",
    });
    const dist = { ...npmVersion.dist, integrity: "sha1-abc" };
    expect(await run(version({ dist }), NPM_PURL)).toMatchObject({ reason: "bad_integrity" });
    expect(await run(version({ dist: {} }), NPM_PURL)).toMatchObject({ state: "none" });
  });

  test("one unreadable package does not stop the rest", async () => {
    const h = start();
    h.answers[URLS.npm] = () => new Response("<html>");
    await h.sync();
    expect(evidenceOf(h, NPM_PURL)).toMatchObject({ state: "unverified", reason: "unreadable" });
    expect(evidenceOf(h, PYPI_PURL)).toMatchObject({ state: "none" });
  });

  const files = recordedJson<{ urls: { filename: string; packagetype: string }[] }>(
    "pypi-sampleproject.version.json",
  ).urls;
  const only = (urls: unknown[]) => ({ [URLS.pypi]: reply({ urls }) });

  test("PyPI: attested, partial, failing and no files", async () => {
    const source = files.filter((f) => f.packagetype === "sdist");
    expect(await run(only(source), PYPI_PURL)).toMatchObject({
      state: "attested",
      repository: "pypa/sampleproject",
    });
    expect(await run(only([...source, ...source]), PYPI_PURL)).toMatchObject({
      state: "partial",
      files_asked: 1,
      files_total: 2,
    });
    // The source file's attestation, handed out for the wheel.
    const swapped = { [URLS.pypiWheel]: reply(recordedJson("pypi-sampleproject.provenance.json")) };
    expect(await run(swapped, PYPI_PURL)).toMatchObject({
      state: "unverified",
      reason: "subject_mismatch",
    });
    expect(await run(only([]), PYPI_PURL)).toMatchObject({ state: "not_covered" });
  });

  test("PyPI: provenance switched off for now changes nothing that is known, and says so", async () => {
    const h = start();
    await h.sync();
    const known = evidenceOf(h, PYPI_PURL);
    expect(known).toBeDefined();
    h.options.now += 31 * 86_400_000;
    h.answers[URLS.pypiSource] = reply({}, 403);
    await h.sync();
    expect(evidenceOf(h, PYPI_PURL)).toEqual(known);
    expect(gapOf(h, "registries")).toBe(GAPS.versionsLeft(1));
  });

  test("PyPI: once it is off, the run asks it no more and goes on with npm", async () => {
    const h = start();
    h.answers[URLS.compare] = reply([
      change("added", PYPI_PURL),
      change("added", "pkg:pypi/second@1.0.0"),
    ]);
    h.answers[URLS.pypiSource] = reply({}, 403);
    await h.sync();
    expect(h.urls().some((u) => u.includes("second"))).toBe(false);
    expect(evidenceOf(h, NPM_PURL)).toMatchObject({ state: "attested" });
    expect(gapOf(h, "registries")).toBe(GAPS.versionsLeft(2));
  });

  test("an answer without its list is unreadable, not an absence", async () => {
    const unreadable = { state: "unverified", reason: "unreadable" };
    expect(await run({ [URLS.npmAttestations]: reply({}) }, NPM_PURL)).toMatchObject(unreadable);
    for (const answers of [
      { [URLS.pypi]: reply({}) },
      { [URLS.pypiSource]: reply({}) },
      { [URLS.pypiSource]: reply({ attestation_bundles: [{}] }) },
    ]) {
      expect(await run(answers, PYPI_PURL)).toMatchObject(unreadable);
    }
  });

  test("an unreadable answer replaces nothing, and is asked again in the next run after the others", async () => {
    const h = start();
    await h.sync();
    h.options.now += 31 * 86_400_000;
    const good = h.answers[URLS.npm];
    h.answers[URLS.npm] = reply({}, 403);
    await h.sync();
    expect(evidenceOf(h, NPM_PURL)).toMatchObject({ state: "attested" });
    expect(gapOf(h, "registries")).toBe(GAPS.versionsLeft(1));

    const fresh = start();
    fresh.answers[URLS.npm] = reply({}, 403);
    await fresh.sync();
    expect(evidenceOf(fresh, NPM_PURL)).toMatchObject({ reason: "unreadable" });
    const store = supplyChainStore(fresh.db, new AbortController().signal);
    const later = fresh.options.now + 31 * 86_400_000;
    expect(store.packagesToAsk(ROOTS_VERSION, fresh.options.now)).toEqual([NPM_PURL]);
    expect(store.packagesToAsk(ROOTS_VERSION, later)).toEqual([PYPI_PURL, NPM_PURL]);
    if (good !== undefined) fresh.answers[URLS.npm] = good;
    await fresh.sync();
    expect(evidenceOf(fresh, NPM_PURL)).toMatchObject({ state: "attested" });
  });

  test("npm: provenance of an older version is there and unverified, not absent", async () => {
    const older = { predicateType: "https://slsa.dev/provenance/v0.2", bundle: {} };
    expect(
      await run({ [URLS.npmAttestations]: reply({ attestations: [older] }) }, NPM_PURL),
    ).toMatchObject({ state: "unverified", reason: "other_predicate" });
  });

  test("PyPI: a publisher that is not GitHub", async () => {
    const gitlab = {
      attestation_bundles: [{ publisher: { kind: "GitLab" }, attestations: [{}] }],
    };
    expect(await run({ [URLS.pypiSource]: reply(gitlab) }, PYPI_PURL)).toMatchObject({
      state: "unverified",
      reason: "other_publisher",
    });
  });

  test("a version the registry does not have is not covered, not clean", async () => {
    const notFound = { state: "not_covered", reason: "not_found" };
    expect(await run({ [URLS.npm]: reply({}, 404) }, NPM_PURL)).toMatchObject(notFound);
    expect(await run({ [URLS.pypi]: reply({}, 404) }, PYPI_PURL)).toMatchObject(notFound);
    expect(await run({ [URLS.npmAttestations]: reply({}, 404) }, NPM_PURL)).toMatchObject({
      state: "none",
      repository: "sigstore/sigstore-js",
    });
  });

  test("PyPI: a file listed without its digest cannot be checked and is not asked about", async () => {
    const h = start();
    h.answers[URLS.pypi] = reply({ urls: [{ filename: "a.tar.gz", packagetype: "sdist" }] });
    await h.sync();
    expect(evidenceOf(h, PYPI_PURL)).toMatchObject({ state: "not_covered" });
    expect(h.urls().filter((u) => u.includes("/integrity/"))).toEqual([]);
  });

  test("PyPI: an attestation that is no bundle, or names no repository, is unverified", async () => {
    const from = (publisher: object) => ({
      [URLS.pypiSource]: reply({ attestation_bundles: [{ publisher, attestations: [{}] }] }),
    });
    expect(
      await run(from({ kind: "GitHub", repository: "pypa/sampleproject" }), PYPI_PURL),
    ).toMatchObject({ state: "unverified", reason: "bundle_malformed" });
    expect(await run(from({ kind: "GitHub" }), PYPI_PURL)).toMatchObject({
      state: "unverified",
      reason: "other_publisher",
    });
  });

  test("a registry that is down ends the step and keeps what was known", async () => {
    const h = start();
    await h.sync();
    h.options.now += 31 * 86_400_000;
    h.answers[URLS.npm] = reply({}, 503);
    await h.sync();
    expect(gapOf(h, "registries")).toBe(GAPS.status("npm", 503));
    expect(evidenceOf(h, NPM_PURL)).toMatchObject({ state: "attested" });
  });
});

describe("what is sent to npm and PyPI", () => {
  const registryCalls = (h: Harness) => h.urls().filter((u) => /npmjs|pypi/.test(u));

  test("nothing while registries is off, and nothing is recorded", async () => {
    const h = start({ registries: false });
    await h.sync();
    expect(registryCalls(h)).toEqual([]);
    expect(h.ledger).toEqual([]);
    expect(readRepoStates(h.db)[0]?.steps.registries).toBeUndefined();
  });

  test("nothing when the request cannot be recorded", async () => {
    const h = start();
    h.options.ledgerFails = true;
    await h.sync();
    expect(registryCalls(h)).toEqual([]);
    expect(gapOf(h, "registries")).toBe(GAPS.registryRecord);
  });

  test("never a name the owner listed, the owner's scope, or a package of another registry", async () => {
    const h = start({ privatePackages: ["acme-*", "@hidden/*"] });
    const packages = [
      "pkg:npm/acme-billing@1.0.0",
      "pkg:npm/%40hidden/x@1.0.0",
      "pkg:npm/%40cli/x@1.0.0",
      "pkg:pypi/Acme_Internal@1.0.0",
      "pkg:npm/web@1.0.0?repository_url=https://npm.acme.example",
    ];
    h.answers[URLS.compare] = reply(packages.map((p) => change("added", p)));
    h.answers[URLS.report] = reply({ packages: packages.map((p) => sbomPackage(p, p)) });
    await h.sync();
    expect(registryCalls(h)).toEqual([]);
    expect(h.ledger).toEqual([]);
  });
});
