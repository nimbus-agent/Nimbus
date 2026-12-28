/** What the supply-chain sync reads from GitHub, step by step (I70). */
import { afterEach, describe, expect, test } from "bun:test";
import { unplantForTest } from "../honeytoken/testing/planted.test-helpers.ts";
import { GAPS } from "./gaps.ts";
import { nextLinkAddress } from "./github-steps.ts";
import { decodeSnappy } from "./snappy.ts";
import { readRepoStates } from "./store.ts";
import {
  BUNDLE_URL,
  change,
  FILE_SHA256,
  type Harness,
  harness,
  NPM_PURL,
  REPORT_ID,
  recorded,
  reply,
  sbomPackage,
  TAG,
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

describe("the next address of a Link header", () => {
  test.each([
    ['<https://a/1>; rel="next"', "https://a/1"],
    ['<https://a/1>;rel="next"', "https://a/1"],
    ['<https://a/1> \n ; rel="next"', "https://a/1"],
    [
      '<https://a/0>; rel="prev", <https://a/2>; rel="next", <https://a/9>; rel="last"',
      "https://a/2",
    ],
    ['noise > <https://a/3>; rel="next"', "https://a/3"],
    ['<<https://a/4>; rel="next"', "<https://a/4"],
    ['<https://a/<5>; rel="next"', "https://a/<5"],
  ])("reads %j", (link, address) => {
    expect(nextLinkAddress(link)).toBe(address);
  });

  test.each([
    "",
    '<https://a/1>; rel="prev"',
    '<>; rel="next"',
    'https://a/1>; rel="next"',
    '<https://a/1; rel="next"',
    '<https://a/1>> ; rel="next"',
    '<https://a/1>, rel="next"',
    '<https://a/1>; type="x"; rel="next"',
  ])("reads none from %j", (link) => {
    expect(nextLinkAddress(link)).toBeUndefined();
  });

  test("a header built to make a pattern backtrack is read once", () => {
    for (const part of ["<", "<>", "<a>; ", "> ", "<a> "]) {
      expect(nextLinkAddress(part.repeat(200_000))).toBeUndefined();
    }
  }, 20_000);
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
  test("is read in the same run, once GitHub has written it", async () => {
    const h = start();
    const written = h.answers[URLS.report] ?? reply({}, 404);
    let asked = 0;
    h.answers[URLS.report] = () => {
      asked += 1;
      return asked < 3 ? new Response(null, { status: 202 }) : written();
    };
    await h.sync();
    expect(gapOf(h, "packages")).toBeNull();
    expect(h.waits).toEqual([10_000, 10_000]);
  });

  test("a report still being written is asked for again; one that is gone is replaced", async () => {
    const h = start();
    const good = h.answers[URLS.report];
    h.answers[URLS.report] = reply({}, 202);
    await h.sync();
    expect(gapOf(h, "packages")).toBe(GAPS.packagesPending);
    expect(readRepoStates(h.db)[0]?.sbomReportId).toBe(REPORT_ID);
    expect(h.waits).toEqual(Array.from({ length: 6 }, () => 10_000));
    h.waits.length = 0;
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
    const blob = "https://dgpproduction.blob.core.windows.net/sbom-reports/report.json?se=1";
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

test("a next page named by the repository's id is asked at the listed repository", async () => {
  const h = start();
  h.answers[URLS.compare] = reply([change("added", NPM_PURL)], 200, {
    link: `<https://api.github.com/repositories/42/dependency-graph/compare/${TAG}...trunk?page=2>; rel="next"`,
  });
  h.answers[`${URLS.compare}?page=2`] = reply([change("removed", NPM_PURL)]);
  await h.sync();
  expect(h.rows("SELECT change FROM sbom_change")).toHaveLength(2);
  expect(gapOf(h, "changes")).toBeNull();
  h.answers[URLS.compare] = reply([], 200, {
    link: '<https://api.github.com/repositories/42/issues?page=2>; rel="next"',
  });
  await h.sync();
  expect(gapOf(h, "changes")).toBe(GAPS.changesCut);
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

  test("a bundle that cannot be fetched leaves out its own file only", async () => {
    const h = start();
    const lost = "https://tmaproduction.blob.core.windows.net/attestations/2.json.sn";
    const second = "a".repeat(64);
    const ofSecond = URLS.attestations.replace(FILE_SHA256, second);
    h.answers[URLS.latest] = reply({
      tag_name: TAG,
      assets: [
        { name: "b", digest: `sha256:${second}` },
        { name: "gh.tar.gz", digest: `sha256:${FILE_SHA256}` },
      ],
    });
    h.answers[lost] = reply({}, 500);
    h.answers[ofSecond] = listed([{ bundle_url: lost }]);
    // The lost one does not hide the good one of the same file either.
    h.answers[URLS.attestations] = listed([{ bundle_url: lost }, { bundle_url: BUNDLE_URL }]);
    await h.sync();
    const why = GAPS.status("GitHub's storage", 500);
    const stored = () => h.rows("SELECT name, is_signed FROM sbom_artifact");
    expect(gapOf(h, "artifacts")).toBe(GAPS.filesUnread(1, why));
    expect(stored()).toEqual([{ name: "gh.tar.gz", is_signed: 1 }]);
    // With none left to check the step failed, and what it knew stays.
    h.answers[URLS.attestations] = listed([{ bundle_url: lost }]);
    await h.sync();
    expect(gapOf(h, "artifacts")).toBe(why);
    expect(stored()).toHaveLength(1);
  });

  test("a bundle may stand on GitHub's storage as plain JSON, with space before it", async () => {
    const h = start();
    const plain = decodeSnappy(recorded("gh-cli-slsa.json.sz"), 1_000_000);
    h.answers[BUNDLE_URL] = () => new Response(`\r\n ${new TextDecoder().decode(plain)}`);
    await h.sync();
    expect(h.rows("SELECT is_signed FROM sbom_artifact")).toEqual([{ is_signed: 1 }]);
  });

  test("an answer without the list of attestations is no answer, and what was known stays", async () => {
    const h = start();
    await h.sync();
    h.answers[URLS.attestations] = reply({});
    await h.sync();
    expect(gapOf(h, "artifacts")).toBe(GAPS.unreadable("GitHub"));
    expect(h.rows("SELECT is_signed FROM sbom_artifact")).toEqual([{ is_signed: 1 }]);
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
