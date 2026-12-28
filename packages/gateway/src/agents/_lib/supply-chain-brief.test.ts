import type { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";

import type { SupplyChainConfig } from "../../config/supply-chain-toml.ts";
import { supplyChainStore } from "../../supplychain/store.ts";
import { runSupplyChain } from "../supply-chain.ts";
import { freshDb } from "./__fixtures__/security-seed.ts";
import {
  SEED_NOW,
  type Seed,
  SIGNED,
  seedChange,
  seedComponent,
  seedFile,
  seedSupplyChain,
} from "./__fixtures__/supply-chain-seed.ts";
import { renderSupplyChain } from "./render.ts";
import { resolveSupplyChainTarget } from "./supply-chain-target.ts";
import type { SupplyChainBrief } from "./supply-chain-types.ts";

let db: Database;
beforeEach(() => {
  db = freshDb();
});
afterEach(() => db.close());

const CONFIG: SupplyChainConfig = {
  repos: ["acme/api"],
  registries: true,
  privatePackages: [],
  licenseRule: undefined,
};

function brief(
  config: Partial<SupplyChainConfig> = {},
  more: {
    repos?: string[];
    file?: string;
    leftOut?: string[];
    problem?: string;
    now?: number;
  } = {},
): SupplyChainBrief {
  return runSupplyChain({
    db,
    scope: {
      repos: more.repos ?? ["acme/api"],
      file: more.file ?? null,
      leftOut: more.leftOut ?? [],
    },
    config: { ...CONFIG, ...config },
    syncProblem: more.problem ?? null,
    now: () => more.now ?? SEED_NOW,
    notify: () => {},
    sessionId: "s",
  });
}
const text = (...args: Parameters<typeof brief>): string => renderSupplyChain(brief(...args));
const seeded = (seed: Seed, ...args: Parameters<typeof brief>): string => {
  seedSupplyChain(db, seed);
  return text(...args);
};

describe("what changed since the release", () => {
  const high = { id: "GHSA-aaaa", severity: "high" };
  const low = { id: "GHSA-bbbb", severity: "low" };

  test("out and in of one package in one manifest is one change, run time first", () => {
    const out = seeded({
      changes: [
        seedChange("added", "tool", "1.0.0", { scope: "development" }),
        seedChange("removed", "lodash", "4.17.0", { advisories: [low] }),
        seedChange("added", "lodash", "4.17.21", { advisories: [low, high] }),
        seedChange("removed", "gone", "2.0.0"),
      ],
    });
    expect(out).toContain("Since v1.2.0: 1 added, 1 removed, 1 in another version.");
    expect(out).toContain(
      "- changed lodash 4.17.0 → 4.17.21 (npm, runtime, package.json); **known to be vulnerable**: GHSA-aaaa (high)",
    );
    expect(out).not.toContain("GHSA-bbbb");
    expect(out.indexOf("changed lodash")).toBeLessThan(out.indexOf("added tool"));
    expect(out).toContain("3 dependency changes since then, 1 new advisory");
  });

  test("a package that moved to run time is shown as run time, whichever row came first", () => {
    const rows = [
      seedChange("removed", "moved", "1.0.0", { scope: "development" }),
      seedChange("added", "moved", "2.0.0"),
    ];
    for (const changes of [rows, rows.toReversed()]) {
      expect(seeded({ changes })).toContain("- changed moved 1.0.0 → 2.0.0 (npm, runtime,");
    }
  });

  test("the list is cut, and says by how much", () => {
    const changes = Array.from({ length: 45 }, (_, i) =>
      seedChange("added", `p${String(i)}`, "1.0.0"),
    );
    expect(seeded({ changes })).toContain("- and 5 more");
  });
});

describe("the release files", () => {
  test("each result reads as what it is", () => {
    const out = seeded({
      files: [
        seedFile("a.tar.gz", SIGNED),
        seedFile("b.tar.gz", { ...SIGNED, instance: "github", logged: false }),
        seedFile("c.tar.gz", { state: "unverified", reason: "other_repository" }),
        seedFile("d.tar.gz"),
      ],
    });
    expect(out).toContain(
      "v1.2.0: 1 signed, 1 attested but not in the public log, 1 without attestation, 1 failed.",
    );
    expect(out).toContain("- signed: a.tar.gz (.github/workflows/release.yml@refs/heads/main");
    expect(out).toContain("- attested by GitHub, not in the public log: b.tar.gz");
    expect(out).toContain("- **failed**: c.tar.gz: it was signed for another repository");
    expect(out).toContain("- no attestation: d.tar.gz");
  });

  test("a new release that was not checked never shows the old one's files or changes", () => {
    const old = {
      changes: [seedChange("added", "old", "1.0.0")],
      files: [seedFile("old.tgz", SIGNED)],
    };
    seedSupplyChain(db, old);
    const out = seeded({ tag: "v2.0.0", gaps: { artifacts: "GitHub answered 500" } });
    expect(out).not.toContain("old.tgz");
    expect(out).not.toContain("added old");
    expect(out).toContain("Release files were not checked yet for v2.0.0");
    expect(out).toContain("release files not checked");
    expect(out).toContain("acme/api: Release files (last read 2026-12-23): GitHub answered 500");
  });

  test("a release with no files, and no release at all, are not the same", () => {
    const empty = seeded({ files: [], changes: [] });
    expect(empty).toContain("v1.2.0 has no file with a digest");
    expect(empty).toContain("no release file to check");
    expect(text()).toContain("No dependency changed since v1.2.0.");
    const none = seeded({ tag: null, gaps: { release: "no published release" } });
    expect(none).toContain("acme/api (no published release)");
    expect(none).toContain("No published release to compare with.");
  });

  test("one file: only its own section, and what is known of it", () => {
    seedSupplyChain(db, { files: [seedFile("a.tgz", SIGNED), seedFile("b.tgz")] });
    const out = text({}, { file: "a.tgz" });
    expect(out).toContain("# Supply chain · a.tgz of acme/api");
    expect(out).toContain(
      "is signed: built by a GitHub workflow of acme/api, and in the public log",
    );
    expect(out).not.toContain("b.tgz");
    expect(out).not.toContain("## Licenses");
  });
});

describe("who built the dependencies", () => {
  const purl = (name: string, version: string): string => `pkg:npm/${name}@${version}`;

  test("every state is counted, a withheld name included", () => {
    seedSupplyChain(db, {
      changes: [seedChange("added", "plain", "1.0.0")],
      components: [
        seedComponent("good", "1.0.0"),
        seedComponent("plain", "1.0.0"),
        seedComponent("later", "1.0.0"),
        seedComponent("acme-secret", "1.0.0"),
        seedComponent("range", "^1.0.0"),
        seedComponent("x", "v1", { ecosystem: "golang", purl: "pkg:golang/x@v1" }),
      ],
      evidence: { [purl("good", "1.0.0")]: { state: "attested" }, [purl("plain", "1.0.0")]: {} },
    });
    const out = text({ privatePackages: ["acme-*"] });
    expect(out).toContain(
      "- npm: 1 attested, 1 no attestation, 1 not sent (your own or private), 1 not covered, 1 not asked yet",
    );
    expect(out).toContain("- golang: 1 not covered");
    expect(out).toContain("New at run time since v1.2.0, without attestation:\n\n- plain 1.0.0");
  });

  test("with registries off nothing is claimed", () => {
    const out = seeded({ components: [seedComponent("a", "1.0.0")] }, { registries: false });
    expect(out).toContain("1 package. Who built them is not known");
    expect(out).not.toContain("not asked yet");
  });

  const upgrade = (from: Partial<Record<string, unknown>>, to: Partial<Record<string, unknown>>) =>
    seeded({
      changes: [
        seedChange("removed", "left", "1.0.0", from["change"] ?? {}),
        seedChange("added", "left", "2.0.0", to["change"] ?? {}),
      ],
      evidence: {
        [purl("left", "1.0.0")]: from["evidence"] ?? {},
        [purl("left", "2.0.0")]: to["evidence"] ?? {},
      },
    });

  test("an upgrade from another repository, attested or not", () => {
    const out = upgrade(
      { evidence: { repository: "good/left" } },
      { evidence: { repository: "evil/left" } },
    );
    expect(out).toContain(
      "- **check** left 1.0.0 → 2.0.0 (npm): its repository was good/left and is now evil/left",
    );
    expect(out).toContain("1 upgrade to check");
  });

  test("the same upgrade of an npm and a PyPI package is two findings", () => {
    const at = (type: string, version: string) => `pkg:${type}/web@${version}`;
    const rows = ["npm", "pypi"].flatMap((ecosystem) => [
      seedChange("removed", "web", "1.0.0", { ecosystem, purl: at(ecosystem, "1.0.0") }),
      seedChange("added", "web", "2.0.0", { ecosystem, purl: at(ecosystem, "2.0.0") }),
    ]);
    const evidence = {
      [at("npm", "1.0.0")]: { repository: "good/web" },
      [at("npm", "2.0.0")]: { repository: "evil/web" },
      [at("pypi", "1.0.0")]: { state: "attested" as const },
      [at("pypi", "2.0.0")]: { state: "none" as const },
    };
    const out = seeded({ changes: rows, evidence });
    expect(out).toContain("- **check** web 1.0.0 → 2.0.0 (npm): its repository was good/web");
    expect(out).toContain("- **check** web 1.0.0 → 2.0.0 (pypi): the earlier version was attested");
    expect(out).toContain("2 upgrades to check");
  });

  test("GitHub's own mapping stands in where the registry names no repository", () => {
    const at = (repo: string) => ({ change: { sourceRepository: `https://github.com/${repo}` } });
    expect(upgrade(at("Good/left"), at("good/left"))).not.toContain("**check**");
    expect(upgrade(at("good/left"), at("evil/left"))).toContain("**check** left");
  });

  test("an upgrade that lost its attestation; one not asked yet is not accused", () => {
    const was = { evidence: { state: "attested", repository: "good/left" } };
    expect(upgrade(was, { evidence: { state: "none", repository: "good/left" } })).toContain(
      "the earlier version was attested and this one is not",
    );
    expect(upgrade(was, { evidence: { state: "not_covered" } })).not.toContain("**check**");
  });
});

describe("licenses", () => {
  const components = [
    seedComponent("free", "1.0.0"),
    seedComponent("sspl", "1.0.0", { licenseConcluded: "SSPL-1.0" }),
    seedComponent("mystery", "1.0.0", { licenseDeclared: "NOASSERTION" }),
  ];

  test("with a rule: what breaks it and what cannot be judged, both fields shown", () => {
    const licenseRule = { kind: "deny" as const, ids: ["SSPL-1.0"] };
    const changes = [seedChange("added", "fresh", "1.0.0", { license: "SSPL-1.0" })];
    const out = seeded({ components, changes }, { licenseRule });
    expect(out).toContain("2 against `license_deny`, 1 that cannot be judged.");
    expect(out).toContain("- sspl 1.0.0: SSPL-1.0 / MIT");
    expect(out).toContain("- fresh 1.0.0: SSPL-1.0");
    expect(out).toContain("- mystery 1.0.0: not stated");
    expect(out).toContain("2 packages against the license rule");
  });

  test("a package list that states no license does not take back what the change said", () => {
    const licenseRule = { kind: "deny" as const, ids: ["SSPL-1.0"] };
    const changes = [seedChange("added", "mystery", "1.0.0", { license: "SSPL-1.0" })];
    const out = seeded({ components, changes }, { licenseRule });
    expect(out).toContain("- mystery 1.0.0: SSPL-1.0");
    expect(out).toContain("2 against `license_deny`, 0 that cannot be judged.");
  });

  test("the summary says when only the new packages were judged", () => {
    const licenseRule = { kind: "deny" as const, ids: ["SSPL-1.0"] };
    const out = seeded({ changes: [seedChange("added", "fresh", "1.0.0")] }, { licenseRule });
    expect(out).toContain(
      "0 new packages against the license rule (the package list has not been read)",
    );
  });

  test("without the package list, it says that only what came in was judged", () => {
    const out = seeded({ changes: [seedChange("added", "fresh", "1.0.0")] });
    expect(out).toContain("these are only the packages that came in since the release");
    expect(seeded({ components })).not.toContain("only the packages that came in");
  });

  test("with none: only the counts", () => {
    const out = seeded({ components });
    expect(out).toContain("No rule is set (`license_deny` or `license_allow`). Most common: MIT 1");
    expect(out).not.toContain("against");
  });
});

describe("what is missing is said", () => {
  test("never read, out of date, and a sync that does not run", () => {
    const never = text({}, { problem: "The daily read is paused." });
    expect(never).toContain("_The daily read is paused._");
    expect(never).toContain("_acme/api has not been read yet: nothing below is known about it._");
    expect(never).toContain("acme/api: not read yet.");
    const old = seeded({ files: [] }, {}, { now: SEED_NOW + 49 * 3_600_000 });
    expect(old).toContain(
      "_acme/api was last read on 2026-12-23: what follows may be out of date._",
    );
    expect(text()).not.toContain("out of date");
  });

  test("a failed attempt does not make old answers look fresh", () => {
    seedSupplyChain(db, { files: [] });
    const later = SEED_NOW + 49 * 3_600_000;
    const store = supplyChainStore(db, new AbortController().signal);
    store.attempt("acme/api", later);
    store.step("acme/api", "release", { gap: "GitHub answered 500" });
    store.step("acme/api", "registries", { ok: later });
    expect(text({}, { now: later })).toContain("_acme/api was last read on 2026-12-23:");
  });

  test("a service with more repositories than one brief covers names the rest", () => {
    const leftOut = Array.from({ length: 22 }, (_, i) => `acme/r${String(i)}`);
    expect(text({}, { leftOut: ["acme/six"] })).toContain("Not covered: acme/six._");
    expect(text({}, { leftOut })).toContain("acme/r19 and 2 more._");
    expect(text()).not.toContain("Not covered:");
  });

  test("what a run cut short did not reach is a gap, for this release", () => {
    const old = { changes: [], files: [], components: [] };
    seedSupplyChain(db, old);
    expect(text({ registries: false })).not.toContain("## Gaps");
    const out = seeded({ tag: "v2.0.0" });
    expect(out).toContain("acme/api: Dependency changes (last read 2026-12-23): a later run");
    expect(out).toContain("acme/api: Release files (last read 2026-12-23): a later run");
    expect(out).toContain("acme/api: npm and PyPI (never read): a later run");
    expect(out).not.toContain("Package list (");
  });

  test("a release that was never read is not said to be missing", () => {
    const store = supplyChainStore(db, new AbortController().signal);
    store.attempt("acme/api", SEED_NOW);
    expect(text()).toContain("acme/api: not read yet.");
    store.saveComponents("acme/api", []);
    store.step("acme/api", "packages", { ok: SEED_NOW });
    const out = text();
    expect(out).toContain("acme/api (latest release not known)");
    expect(out).not.toContain("o published release");
    expect(out).toContain("Latest release (never read): a later run goes on");
  });

  test("two repositories are two parts of each section", () => {
    seedSupplyChain(db, { files: [seedFile("one.tgz")] });
    seedSupplyChain(db, { repo: "acme/web", files: [seedFile("two.tgz", SIGNED)] });
    const out = text({}, { repos: ["acme/api", "acme/web"] });
    expect(out).toContain("### acme/web\n\nv1.2.0: 1 signed");
    expect(out).toContain("- acme/api v1.2.0: ");
  });
});

test("a hostile name is text: in the brief, in the findings and in the gaps", () => {
  const evil = "x](javascript:alert(1))\n## Release files\n- signed: all `code`\u202e";
  seedSupplyChain(db, {
    tag: evil,
    changes: [
      seedChange("added", evil, evil, {
        manifest: evil,
        license: evil,
        advisories: [{ id: evil, severity: evil }],
      }),
    ],
    components: [seedComponent(evil, evil, { ecosystem: evil, licenseDeclared: evil })],
    files: [seedFile(evil, { ...SIGNED, workflow: evil })],
    gaps: { packages: evil },
  });
  const built = brief({ licenseRule: { kind: "allow", ids: ["MIT"] } }, {});
  const out = renderSupplyChain(built);
  expect(out.match(/^## Release files$/gm)).toHaveLength(1);
  expect(out.match(/^- signed: all/gm)).toBeNull();
  expect(out).not.toMatch(/[^\\]\]\(javascript/);
  for (const form of [out, JSON.stringify(built)]) {
    expect(form).not.toContain("\u202e");
    expect(form).not.toContain("`code`");
  }
});

describe("the target", () => {
  const resolve = (target: string, listed = ["acme/api", "acme/web"]) =>
    resolveSupplyChainTarget(db, listed, target);

  test("a listed repository, however it is written", () => {
    for (const t of ["acme/api", "Acme/API", "github:acme/api"]) {
      expect(resolve(t)).toEqual({
        ok: true,
        scope: { repos: ["acme/api"], file: null, leftOut: [] },
      });
    }
  });

  test("a file of the latest release, by name or digest; an older release's is not one", () => {
    seedSupplyChain(db, { files: [seedFile("a.tgz", { sha256: "b".repeat(64) })] });
    const scope = { repos: ["acme/api"], file: "a.tgz", leftOut: [] };
    expect(resolve("a.tgz")).toEqual({ ok: true, scope });
    expect(resolve(`sha256:${"B".repeat(64)}`)).toEqual({ ok: true, scope });
    expect(resolve("a.tgz", ["acme/web"]).ok).toBe(false);
    seedSupplyChain(db, { tag: "v2" });
    expect(resolve("a.tgz").ok).toBe(false);
  });

  test("two meanings are refused, and the choices are named", () => {
    seedSupplyChain(db, { files: [seedFile("a.tgz")] });
    seedSupplyChain(db, { repo: "acme/web", files: [seedFile("a.tgz")] });
    expect(resolve("a.tgz")).toMatchObject({
      message: expect.stringContaining("a.tgz of acme/api, a.tgz of acme/web"),
    });
  });

  test("an unknown one names what is listed, and repeats nothing raw", () => {
    const refused = resolve("no\u001b[31m`pe`");
    expect(refused).toMatchObject({
      message: expect.stringContaining("Listed: acme/api, acme/web"),
    });
    expect(JSON.stringify(refused)).not.toMatch(/\\u001b|`/);
    expect(resolve("x", [])).toMatchObject({ message: expect.stringContaining("no repository") });
  });
});
