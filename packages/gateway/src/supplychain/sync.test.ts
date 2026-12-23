/**
 * The supply-chain sync over the real store, index and signature check; only the network is faked.
 * The attestations are real, recorded ones. The rest of GitHub's replies follow its documentation.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { plantForTest, unplantForTest } from "../honeytoken/testing/planted.test-helpers.ts";
import { RateLimitError, UnauthenticatedError } from "../sync/types.ts";
import { GAPS } from "./gaps.ts";
import { readRepoStates } from "./store.ts";
import { isSupplyChainRefusal } from "./sync.ts";
import {
  BUNDLE_URL,
  change,
  type Harness,
  harness,
  NPM_PURL,
  PYPI_PURL,
  REPORT_ID,
  recordedJson,
  reply,
  sbomPackage,
  TAG,
  TOKEN,
  URLS,
} from "./testing/harness.ts";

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

describe("a run where everything answers", () => {
  test("stores the changes, the packages, the signed file and the evidence", async () => {
    const h = start();
    await h.sync();
    expect(h.rows("SELECT repo, name, is_signed, state, logged, level FROM sbom_artifact")).toEqual(
      [
        {
          repo: "cli/cli",
          name: "gh.tar.gz",
          is_signed: 1,
          state: "verified",
          logged: 1,
          level: "SLSA Build L2",
        },
      ],
    );
    expect(h.rows("SELECT change, purl, scope FROM sbom_change")).toEqual([
      { change: "added", purl: NPM_PURL, scope: "runtime" },
    ]);
    expect(h.rows("SELECT ecosystem, name, version FROM sbom_component ORDER BY name")).toEqual([
      { ecosystem: "npm", name: "@sigstore/core", version: "4.0.2" },
      { ecosystem: "pypi", name: "sampleproject", version: "4.0.0" },
    ]);
    expect(evidenceOf(h, NPM_PURL)).toMatchObject({
      state: "attested",
      repository: "sigstore/sigstore-js",
    });
    // Only the source file of the two has an attestation.
    expect(evidenceOf(h, PYPI_PURL)).toMatchObject({
      state: "none",
      repository: "pypa/sampleproject",
      files_asked: 2,
      files_total: 2,
    });
    const [state] = readRepoStates(h.db);
    expect(state).toMatchObject({
      latestReleaseTag: TAG,
      changesReleaseTag: TAG,
      artifactsReleaseTag: TAG,
      sbomReportId: null,
    });
    expect(Object.values(state?.steps ?? {}).map((s) => s.gap)).toEqual([
      null,
      null,
      null,
      null,
      null,
    ]);
  });

  test("the token goes to the API alone, no redirect is followed, and one row per registry is recorded first", async () => {
    const h = start();
    await h.sync();
    for (const { url, init } of h.calls) {
      const sent = new Headers(init.headers).get("authorization");
      expect(sent).toBe(url.startsWith("https://api.github.com/") ? `Bearer ${TOKEN}` : null);
      expect(init.redirect).toBe("manual");
    }
    expect(h.ledger).toEqual(["npm_registry", "pypi"]);
  });

  test("an answer that still holds is not asked for again; after 30 days it is", async () => {
    const h = start();
    await h.sync();
    h.calls.length = 0;
    await h.sync();
    expect(h.urls().filter((u) => !u.includes("github"))).toEqual([BUNDLE_URL]);
    h.options.now += 31 * 86_400_000;
    await h.sync();
    expect(h.urls()).toContain(URLS.npm);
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

describe("what a step does when GitHub does not answer it", () => {
  test("each failure names its reason and leaves the other steps to run", async () => {
    const h = start();
    h.answers[URLS.compare] = reply({}, 403);
    h.answers[URLS.generate] = reply({}, 404);
    await h.sync();
    expect(gapOf(h, "changes")).toBe(GAPS.changesRefused);
    expect(gapOf(h, "packages")).toBe(GAPS.packagesRefused);
    expect(gapOf(h, "artifacts")).toBeNull();
    h.answers[URLS.compare] = reply({}, 422);
    h.answers[URLS.repo] = () => {
      throw new Error("no network");
    };
    await h.sync();
    expect(gapOf(h, "release")).toBe(GAPS.unreachable("GitHub"));
  });

  test("a new release whose files cannot be checked never shows the old release's files as its own", async () => {
    const h = start();
    await h.sync();
    h.answers[URLS.latest] = reply({
      tag_name: "v3",
      assets: [{ name: "new.tar.gz", digest: `sha256:${"a".repeat(64)}` }],
    });
    h.answers[
      `https://api.github.com/repos/cli/cli/attestations/sha256:${"a".repeat(64)}?per_page=10&predicate_type=https%3A%2F%2Fslsa.dev%2Fprovenance%2Fv1`
    ] = reply({}, 500);
    await h.sync();
    const [state] = readRepoStates(h.db);
    expect(state).toMatchObject({ latestReleaseTag: "v3", artifactsReleaseTag: TAG });
    expect(gapOf(h, "artifacts")).toBe(GAPS.status("GitHub", 500));
  });

  test("a new release with no files is checked and empty", async () => {
    const h = start();
    await h.sync();
    h.answers[URLS.latest] = reply({ tag_name: "v3", assets: [] });
    h.answers["https://api.github.com/repos/cli/cli/dependency-graph/compare/v3...trunk"] = reply(
      [],
    );
    await h.sync();
    expect(readRepoStates(h.db)[0]).toMatchObject({
      artifactsReleaseTag: "v3",
      changesReleaseTag: "v3",
    });
    expect(h.rows("SELECT * FROM sbom_artifact")).toEqual([]);
    expect(h.rows("SELECT * FROM sbom_change")).toEqual([]);
  });

  test("no published release drops what the last one left", async () => {
    const h = start();
    await h.sync();
    h.answers[URLS.latest] = reply({}, 404);
    await h.sync();
    expect(gapOf(h, "release")).toBe(GAPS.noRelease);
    expect(gapOf(h, "changes")).toBeUndefined();
    expect(h.rows("SELECT * FROM sbom_artifact")).toEqual([]);
    expect(readRepoStates(h.db)[0]?.latestReleaseTag).toBeNull();
  });

  test("a rate limit and a refused token end the run", async () => {
    const h = start();
    h.answers[URLS.repo] = reply({}, 403, { "x-ratelimit-remaining": "0" });
    await expect(h.sync()).rejects.toBeInstanceOf(RateLimitError);
    const other = start();
    other.answers[URLS.repo] = reply({}, 401);
    await expect(other.sync()).rejects.toBeInstanceOf(UnauthenticatedError);
  });

  test("an answer that is too large is not read to its end", async () => {
    const h = start();
    let sent = 0;
    h.answers[URLS.repo] = () =>
      new Response(
        new ReadableStream({
          pull(c) {
            sent += 1_000_000;
            c.enqueue(new Uint8Array(1_000_000));
          },
        }),
      );
    await h.sync();
    expect(gapOf(h, "release")).toBe(GAPS.tooLarge("GitHub"));
    expect(sent).toBeLessThan(12_000_000);
  });
});

describe("the list of dependency changes", () => {
  test("follows pages of the same address only, and says when it is cut", async () => {
    const h = start();
    const next = `${URLS.compare}?page=2`;
    h.answers[URLS.compare] = reply([change("added", NPM_PURL)], 200, {
      link: `<${next}>; rel="next"`,
    });
    h.answers[next] = reply([change("removed", NPM_PURL)], 200, {
      link: '<https://evil.example/repos>; rel="next"',
    });
    await h.sync();
    expect(h.rows("SELECT change FROM sbom_change ORDER BY id")).toEqual([
      { change: "added" },
      { change: "removed" },
    ]);
    expect(gapOf(h, "changes")).toBe(GAPS.changesCut);
    expect(h.urls().some((u) => u.includes("evil.example"))).toBe(false);
  });

  test("a tag is escaped, never a path", async () => {
    const h = start();
    h.answers[URLS.latest] = reply({ tag_name: "rel/1 #2", assets: [] });
    await h.sync();
    expect(h.urls()).toContain(URLS.compare.replace(TAG, "rel%2F1%20%232"));
  });
});

describe("the package list", () => {
  test("a report still being written is asked for again; one that is gone is replaced", async () => {
    const h = start();
    const good = h.answers[URLS.report];
    h.answers[URLS.report] = reply({}, 202);
    await h.sync();
    expect(gapOf(h, "packages")).toBe(GAPS.packagesPending);
    expect(readRepoStates(h.db)[0]?.sbomReportId).toBe(REPORT_ID);
    h.answers[URLS.report] = reply({}, 404);
    h.calls.length = 0;
    await h.sync();
    expect(h.urls()).not.toContain(URLS.generate);
    if (good !== undefined) h.answers[URLS.report] = good;
    await h.sync();
    expect(h.urls()).toContain(URLS.generate);
    expect(h.rows("SELECT * FROM sbom_component")).toHaveLength(2);
  });

  test("a report on GitHub's storage is read without the token; another host is named and not read", async () => {
    const h = start();
    const blob = "https://objects.githubusercontent.com/report.json";
    h.answers[URLS.report] = reply({}, 302, { location: blob });
    h.answers[blob] = reply({ packages: [sbomPackage("npm:web", "pkg:npm/web@1.0.0")] });
    h.answers["https://registry.npmjs.org/web/1.0.0"] = reply({}, 404);
    await h.sync();
    expect(h.rows("SELECT name FROM sbom_component")).toEqual([{ name: "web" }]);
    expect(evidenceOf(h, "pkg:npm/web@1.0.0")).toMatchObject({
      state: "not_covered",
      reason: "not_found",
    });
    for (const location of [
      "https://evil.example/x",
      "http://objects.githubusercontent.com/x",
      "https://user:pw@objects.githubusercontent.com/x",
      "https://objects.githubusercontent.com:8443/x",
      "https://githubusercontent.com.evil.example/x",
    ]) {
      h.answers[URLS.report] = reply({}, 302, { location });
      h.calls.length = 0;
      await h.sync();
      expect(gapOf(h, "packages")).toBe(GAPS.otherHost(new URL(location).hostname));
      expect(h.urls()).not.toContain(location);
    }
  });
});

describe("who built the release files", () => {
  const listed = (bundles: unknown[]) => reply({ attestations: bundles });
  const other = { bundle: { mediaType: "x" } };

  test("one bad attestation does not hide a good one, in either order", async () => {
    for (const list of [
      [other, { bundle_url: BUNDLE_URL }],
      [{ bundle_url: BUNDLE_URL }, other],
    ]) {
      const h = start();
      h.answers[URLS.attestations] = listed(list);
      await h.sync();
      expect(h.rows("SELECT is_signed FROM sbom_artifact")).toEqual([{ is_signed: 1 }]);
    }
  });

  test("only bad ones read as failed, none at all as none", async () => {
    const h = start();
    h.answers[URLS.attestations] = listed([other]);
    await h.sync();
    expect(h.rows("SELECT is_signed, state, reason FROM sbom_artifact")).toEqual([
      { is_signed: 0, state: "unverified", reason: "bundle_malformed" },
    ]);
    h.answers[URLS.attestations] = reply({}, 404);
    await h.sync();
    expect(h.rows("SELECT state, reason FROM sbom_artifact")).toEqual([
      { state: "none", reason: null },
    ]);
  });

  test("the same attestation proves nothing for another repository", async () => {
    const h = start({ repos: ["cli/cli-fork"] });
    for (const [url, answer] of Object.entries(h.answers)) {
      h.answers[url.replace("/cli/cli", "/cli/cli-fork")] = answer;
    }
    await h.sync();
    expect(h.rows("SELECT is_signed, reason FROM sbom_artifact")).toEqual([
      { is_signed: 0, reason: "other_repository" },
    ]);
  });

  test("files beyond the cap and files without a digest are counted", async () => {
    const h = start();
    const assets = Array.from({ length: 31 }, (_, i) => ({
      name: `f${String(i)}`,
      digest: `sha256:${String(i).padStart(64, "0")}`,
    }));
    h.answers[URLS.latest] = reply({ tag_name: TAG, assets: [...assets, { name: "old" }] });
    await h.sync();
    expect(gapOf(h, "artifacts")).toBe(`${GAPS.filesCut(1)}; ${GAPS.filesWithoutDigest(1)}`);
    expect(h.rows("SELECT * FROM sbom_artifact")).toHaveLength(30);
  });

  test("a build that cannot verify signatures calls nothing unverified", async () => {
    const h = start();
    h.options.verifies = false;
    await h.sync();
    expect(gapOf(h, "artifacts")).toBe(GAPS.cannotVerify);
    expect(gapOf(h, "registries")).toBe(GAPS.cannotVerify);
    expect(h.rows("SELECT * FROM sbom_artifact")).toEqual([]);
    expect(h.rows("SELECT * FROM package_evidence")).toEqual([]);
  });
});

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

  test("PyPI: attested, partial, failing, switched off and no files", async () => {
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
    expect(await run({ [URLS.pypiSource]: reply({}, 403) }, PYPI_PURL)).toMatchObject({
      state: "none",
    });
    expect(await run(only([]), PYPI_PURL)).toMatchObject({ state: "not_covered" });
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

describe("removing, and what is never stored", () => {
  test("a removal in mid-run writes nothing more, and later runs do nothing", async () => {
    const h = start();
    let removal: Promise<void> | undefined;
    const good = h.answers[URLS.report];
    h.answers[URLS.report] = () => {
      removal = h.syncable.abortForRemoval?.();
      return good?.() ?? new Response();
    };
    await h.sync();
    await removal;
    expect(h.rows("SELECT * FROM sbom_component")).toEqual([]);
    const before = h.calls.length;
    await h.sync();
    expect(h.calls).toHaveLength(before);
  });

  test("a repository taken out of the list leaves nothing, evidence included", async () => {
    const h = start();
    await h.sync();
    h.options.config = { ...h.options.config, repos: ["acme/api"] };
    await h.sync();
    for (const table of ["sbom_artifact", "sbom_component", "sbom_change", "package_evidence"]) {
      expect(h.rows(`SELECT * FROM ${table}`)).toEqual([]);
    }
    expect(readRepoStates(h.db).map((s) => s.repo)).toEqual(["acme/api"]);
  });

  test("the repository tried longest ago goes first", async () => {
    const h = start({ repos: ["a/one", "a/two"], registries: false });
    const order = () => [...new Set(h.urls().map((u) => /repos\/(a\/\w+)/.exec(u)?.[1]))];
    h.answers["https://api.github.com/repos/a/one"] = reply({}, 429);
    await expect(h.sync()).rejects.toBeInstanceOf(RateLimitError);
    expect(order()).toEqual(["a/one"]);
    h.calls.length = 0;
    h.answers["https://api.github.com/repos/a/one"] = reply({}, 404);
    h.options.now += 1;
    await h.sync();
    expect(order()).toEqual(["a/two", "a/one"]);
  });

  test("a planted decoy is not stored, wherever it stands (I69)", async () => {
    const h = start();
    const planted = plantForTest();
    h.answers[URLS.compare] = reply([
      change("added", NPM_PURL, { manifest: `config/${planted.github}/package.json` }),
    ]);
    h.answers[URLS.report] = reply({ packages: [sbomPackage(planted.github, NPM_PURL)] });
    await h.sync();
    const stored = JSON.stringify([
      h.rows("SELECT * FROM sbom_change"),
      h.rows("SELECT * FROM sbom_component"),
    ]);
    expect(stored).not.toContain(planted.github);
    expect(planted.sightings().map((s) => s.place)).toContain("index");
  });
});

test("a refused section and an emptied list are the sync's own reasons to pause", async () => {
  const h = start({ repos: [] });
  const reason = h.syncable.preflight?.();
  expect(isSupplyChainRefusal(reason)).toBe(true);
  expect(isSupplyChainRefusal("paused by the owner")).toBe(false);
  await expect(h.sync()).rejects.toThrow("lists no repositories");
});
