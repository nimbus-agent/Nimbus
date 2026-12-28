/** Each answer of GitHub that ends a step of the supply-chain sync, and what the step then says (I70). */
import { afterEach, describe, expect, test } from "bun:test";
import { GAPS } from "./gaps.ts";
import { readRepoStates } from "./store.ts";
import {
  type Answer,
  change,
  type Harness,
  harness,
  reply,
  sbomPackage,
  URLS,
} from "./testing/supply-chain-sync.test-helpers.ts";

let h: Harness;
afterEach(() => h.db.close());

type Step = "release" | "changes" | "packages" | "artifacts";
async function gapWith(url: string, answer: Answer, step: Step): Promise<string | null> {
  h = harness();
  h.answers[url] = answer;
  await h.sync();
  return readRepoStates(h.db)[0]?.steps[step]?.gap ?? null;
}

const CASES: readonly [string, keyof typeof URLS, Answer, Step, string][] = [
  ["a hidden repository", "repo", reply({}, 404), "release", GAPS.noRepository],
  ["no default branch", "repo", reply({}), "release", GAPS.noDefaultBranch],
  ["a release without a tag", "latest", reply({}), "release", GAPS.unreadable("GitHub")],
  ["refused changes", "compare", reply({}, 403), "changes", GAPS.changesRefused],
  ["a comparison GitHub cannot make", "compare", reply({}, 422), "changes", GAPS.notComparable],
  ["changes that are no list", "compare", reply({}), "changes", GAPS.unreadable("GitHub")],
  ["a refused package list", "generate", reply({}, 403), "packages", GAPS.packagesRefused],
  ["a failing package list", "generate", reply({}, 500), "packages", GAPS.status("GitHub", 500)],
  ["a report without an id", "generate", reply({}, 201), "packages", GAPS.unreadable("GitHub")],
  ["a refused report", "report", reply({}, 403), "packages", GAPS.packagesRefused],
  ["a report with no packages", "report", reply({}), "packages", GAPS.unreadable("GitHub")],
  ["refused attestations", "attestations", reply({}, 403), "artifacts", GAPS.attestationsRefused],
  [
    "an attestation without a bundle",
    "attestations",
    reply({ attestations: [{}] }),
    "artifacts",
    GAPS.unreadable("GitHub"),
  ],
];

describe("an answer that ends a step", () => {
  test.each(CASES)("%s", async (_what, url, answer, step, gap) => {
    expect(await gapWith(URLS[url], answer, step)).toBe(gap);
  });

  test("a tag that would change the address is never asked for", async () => {
    const latest = reply({ tag_name: "a..b", assets: [] });
    expect(await gapWith(URLS.latest, latest, "changes")).toBe(GAPS.notComparable);
    expect(h.urls().some((u) => u.includes("/compare/"))).toBe(false);
  });
});

describe("an answer with parts missing", () => {
  test("a change keeps what it has, and one that is no change is left out", async () => {
    const bare = {
      change_type: "added",
      name: "bare",
      vulnerabilities: [{}, { advisory_ghsa_id: "GHSA-1" }],
    };
    await gapWith(
      URLS.compare,
      reply([bare, change("renamed", "pkg:npm/x@1"), { change_type: "added" }]),
      "changes",
    );
    expect(
      h.rows("SELECT name, manifest, ecosystem, purl, version, scope FROM sbom_change"),
    ).toEqual([
      { name: "bare", manifest: "", ecosystem: "", purl: null, version: null, scope: "unknown" },
    ]);
  });

  test("a package without an address is kept by its name; one without a name is not", async () => {
    await gapWith(URLS.report, reply({ packages: [{ name: "plain" }, {}] }), "packages");
    expect(h.rows("SELECT name, purl, ecosystem, version FROM sbom_component")).toEqual([
      { name: "plain", purl: null, ecosystem: null, version: null },
    ]);
  });

  test("packages beyond the cap are counted", async () => {
    const packages = Array.from({ length: 5_002 }, (_, i) =>
      sbomPackage(`p${String(i)}`, `pkg:gem/p${String(i)}@1.0.0`),
    );
    expect(await gapWith(URLS.report, reply({ packages }), "packages")).toBe(GAPS.packagesCut(2));
    expect(h.rows("SELECT COUNT(*) AS n FROM sbom_component")).toEqual([{ n: 5_000 }]);
  });

  test("a next page that GitHub does not name by a good address is cut short", async () => {
    const answer = reply([], 200, { link: '<not an address>; rel="next"' });
    expect(await gapWith(URLS.compare, answer, "changes")).toBe(GAPS.changesCut);
  });
});
