import { describe, expect, test } from "bun:test";

import { bumpJump, compareVersions, isFixedByBump } from "./deps-version.ts";

type Row = readonly [a: string, b: string, expected: -1 | 0 | 1 | null];

function runTable(ecosystem: string | null, rows: readonly Row[]): void {
  for (const [a, b, expected] of rows) {
    test(`${ecosystem ?? "null"}: compare(${JSON.stringify(a)}, ${JSON.stringify(b)}) = ${expected}`, () => {
      expect(compareVersions(ecosystem, a, b)).toBe(expected);
      // Antisymmetry: swapping the sides flips the sign (null stays null).
      const flipped = expected === null ? null : ((0 - expected) as -1 | 0 | 1);
      expect(compareVersions(ecosystem, b, a)).toBe(flipped);
    });
  }
}

const SEMVER_ROWS: readonly Row[] = [
  ["1.2.3", "1.2.3", 0],
  ["1.2.3", "1.2.4", -1],
  ["1.10.0", "1.9.0", 1],
  ["2.0.0", "1.99.99", 1],
  ["v1.2.3", "1.2.3", 0],
  ["=1.2.3", "1.2.3", 0],
  ["1.0.0-alpha", "1.0.0", -1],
  ["1.0.0-alpha", "1.0.0-alpha.1", -1],
  ["1.0.0-alpha.1", "1.0.0-beta", -1],
  ["1.0.0-rc.1", "1.0.0", -1],
  ["1.0.0-beta.2", "1.0.0-beta.11", -1],
  ["1.0.0+build.1", "1.0.0+build.2", 0],
  // Only ONE leading v or = is stripped.
  ["vv1.2.3", "1.2.3", null],
  ["v=1.2.3", "1.2.3", null],
  ["==1.2.3", "1.2.3", null],
  // Not a full semver: no loose coercion.
  ["1.2", "1.2.0", null],
  ["1", "1.0.0", null],
  [" 1.2.3", "1.2.3", null],
  ["1.2.3 ", "1.2.3", null],
  ["01.2.3", "1.2.3", null],
  // Ranges, lists, SHAs.
  [">= 2, < 3", "2.0.0", null],
  ["^1.2.3", "1.2.3", null],
  ["~1.2.3", "1.2.3", null],
  ["1.2.3 - 2.0.0", "1.2.3", null],
  ["1.2.3, 1.2.4", "1.2.3", null],
  ["a1b2c3d4e5f60718293a4b5c6d7e8f9012345678", "1.2.3", null],
  ["", "1.2.3", null],
];

describe("npm (semver)", () => runTable("npm", SEMVER_ROWS));
describe("cargo (semver)", () => runTable("cargo", SEMVER_ROWS));

describe("gomod (Go semver)", () =>
  runTable("gomod", [
    ["v1.2.3", "v1.2.3", 0],
    ["v1.2.3", "v1.2.4", -1],
    ["v1.10.0", "v1.9.0", 1],
    // The leading v is required.
    ["1.2.3", "v1.2.3", null],
    ["vv1.2.3", "v1.2.3", null],
    // +incompatible is dropped.
    ["v2.0.0+incompatible", "v2.0.0", 0],
    ["v2.0.0+incompatible", "v3.1.0+incompatible", -1],
    // Any other build suffix is not a Go version.
    ["v2.0.0+meta", "v2.0.0", null],
    // Pseudo-versions compare as pre-releases.
    ["v0.0.0-20191109021931-daa7c04131f5", "v0.0.1", -1],
    ["v0.0.0-20191109021931-daa7c04131f5", "v0.0.0-20200101000000-aaaaaaaaaaaa", -1],
    ["v1.2.3", "v1.2.4-0.20191109021931-daa7c04131f5", -1],
    ["v1.2.4-0.20191109021931-daa7c04131f5", "v1.2.4", -1],
    ["v1.2.4-pre.0.20191109021931-daa7c04131f5", "v1.2.4-pre", 1],
    // Ranges and SHAs.
    [">= v1.2.3", "v1.2.3", null],
    ["daa7c04131f5", "v1.2.3", null],
  ]));

describe("go (finding-key spelling uses the gomod rules)", () =>
  runTable("go", [
    ["v1.2.3", "v1.3.0", -1],
    ["1.2.3", "v1.3.0", null],
    ["v2.0.0+incompatible", "v2.0.0", 0],
  ]));

const PIP_ROWS: readonly Row[] = [
  // The full PEP 440 chain, each adjacent pair and the ends.
  ["1.0.dev1", "1.0a1", -1],
  ["1.0a1", "1.0a1.post1", -1],
  ["1.0a1.post1", "1.0", -1],
  ["1.0", "1.0.post1.dev1", -1],
  ["1.0.post1.dev1", "1.0.post1", -1],
  ["1.0.dev1", "1.0.post1", -1],
  // Release padding and integer parsing.
  ["1.0", "1.0.0", 0],
  ["1", "1.0.0.0", 0],
  ["01", "1", 0],
  ["1.01.0", "1.1", 0],
  ["1.10", "1.9", 1],
  ["1.2.3", "1.2.3.1", -1],
  ["9007199254740991.0", "9007199254740990.9", 1],
  // A number above Number.MAX_SAFE_INTEGER makes the version unreadable.
  ["9007199254740993.0", "9007199254740992.0", null],
  ["99999999999999999999999999.0", "1.0", null],
  ["1!9007199254740992", "1.0", null],
  ["1.0a9007199254740993", "1.0a9007199254740992", null],
  ["1.0.post9007199254740992", "1.0", null],
  ["1.0.dev9007199254740992", "1.0", null],
  // Epochs.
  ["1!1.0", "2.0", 1],
  ["0!1.0", "1.0", 0],
  ["1!1.0", "2!0.1", -1],
  // Pre-release spellings and ordering.
  ["1.0a1", "1.0alpha1", 0],
  ["1.0b2", "1.0beta2", 0],
  ["1.0rc1", "1.0c1", 0],
  ["1.0rc1", "1.0pre1", 0],
  ["1.0rc1", "1.0preview1", 0],
  ["1.0a", "1.0a0", 0],
  // A separator with no numeral after it is allowed: the numeral is then 0.
  ["1.0a-", "1.0a0", 0],
  ["1.0.post_", "1.0.post0", 0],
  ["1.0.dev-", "1.0.dev0", 0],
  ["1.0a--", "1.0a0", null],
  ["1.0a1", "1.0b1", -1],
  ["1.0b9", "1.0rc1", -1],
  ["1.0rc1", "1.0", -1],
  ["1.0a2", "1.0a10", -1],
  ["1.0.a1", "1.0a1", 0],
  ["1.0-rc.1", "1.0rc1", 0],
  ["1.0RC1", "1.0rc1", 0],
  // Post-release spellings.
  ["1.0.post1", "1.0.r1", 0],
  ["1.0.post1", "1.0-1", 0],
  ["1.0.post1", "1.0post1", 0],
  ["1.0.post1", "1.0.rev1", 0],
  ["1.0.post", "1.0.post0", 0],
  ["1.0.post1", "1.0.post2", -1],
  ["1.0", "1.0.post0", -1],
  // Dev releases.
  ["1.0.dev1", "1.0.dev2", -1],
  ["1.0.dev", "1.0.dev0", 0],
  ["1.0a1.dev1", "1.0a1", -1],
  ["1.0.dev1", "1.0", -1],
  ["1.0.DEV1", "1.0.dev1", 0],
  // A leading v (one) is accepted.
  ["v1.0", "1.0", 0],
  ["V1.0", "1.0", 0],
  ["vv1.0", "1.0", null],
  // Local segments, and anything else, are not compared.
  ["1.0+local", "1.0", null],
  ["1.0+ubuntu.1", "1.0+ubuntu.2", null],
  ["1.0a1b2", "1.0", null],
  ["1.0.post1.post2", "1.0", null],
  ["1.0.dev1.dev2", "1.0", null],
  ["1.0.dev1a1", "1.0", null],
  ["1..0", "1.0", null],
  ["1.0.", "1.0", null],
  [".1.0", "1.0", null],
  ["!1.0", "1.0", null],
  ["1!", "1.0", null],
  ["1.0x", "1.0", null],
  [" 1.0", "1.0", null],
  ["1.0 ", "1.0", null],
  ["", "1.0", null],
  ["v", "1.0", null],
  [">=2,<3", "2.0", null],
  ["~=1.4", "1.4", null],
  ["1.0, 2.0", "1.0", null],
  ["a1b2c3d4e5f60718293a4b5c6d7e8f9012345678", "1.0", null],
];

describe("pip (PEP 440)", () => runTable("pip", PIP_ROWS));
describe("pypi (finding-key spelling uses the pip rules)", () =>
  runTable("pypi", [
    ["1.0.dev1", "1.0a1", -1],
    ["v1.0", "1.0.0", 0],
    ["1.0+local", "1.0", null],
  ]));

describe("ecosystems that are not compared", () => {
  for (const eco of [
    null,
    "github-actions",
    "bundler",
    "maven",
    "gradle",
    "nuget",
    "composer",
    "docker",
    "unknown",
    "",
  ]) {
    test(`${String(eco)} → null`, () => {
      expect(compareVersions(eco, "1.2.3", "1.2.4")).toBeNull();
      expect(compareVersions(eco, "1.2.3", "1.2.3")).toBeNull();
    });
  }
});

describe("bumpJump", () => {
  const rows: ReadonlyArray<
    readonly [
      eco: string | null,
      from: string | null,
      to: string,
      expected: ReturnType<typeof bumpJump>,
    ]
  > = [
    ["npm", "1.2.3", "2.0.0", "major"],
    ["npm", "1.2.3", "1.3.0", "minor"],
    ["npm", "1.2.3", "1.2.4", "patch"],
    ["npm", "1.2.3-rc.1", "1.2.3", "patch"],
    ["npm", "v1.2.3", "1.10.0", "minor"],
    ["cargo", "0.9.9", "1.0.0", "major"],
    ["gomod", "v1.2.3", "v2.0.0+incompatible", "major"],
    ["gomod", "v1.2.3", "v1.2.4-0.20191109021931-daa7c04131f5", "patch"],
    ["go", "v1.2.3", "v1.4.0", "minor"],
    ["pip", "1.0", "2.0", "major"],
    ["pip", "1.0", "1.1", "minor"],
    ["pip", "1.0", "1.0.1", "patch"],
    ["pip", "1.0", "1.0.post1", "patch"],
    ["pip", "1.0a1", "1.0", "patch"],
    ["pip", "1", "1.0.0.1", "patch"],
    ["pypi", "2.9", "3", "major"],
    // An epoch change is not a release jump.
    ["pip", "2.0", "1!1.0", "other"],
    // Downgrade and equal are "other".
    ["npm", "2.0.0", "1.0.0", "other"],
    ["npm", "1.2.3", "1.2.3", "other"],
    ["npm", "v1.2.3", "1.2.3", "other"],
    ["pip", "1.0", "1.0.0", "other"],
    ["pip", "1.0.post1", "1.0", "other"],
    ["gomod", "v1.3.0", "v1.2.9", "other"],
    // Null when either side is null.
    ["npm", null, "1.2.3", null],
    ["npm", "1.2.3", ">= 2, < 3", null],
    ["npm", "a1b2c3d", "1.2.3", null],
    ["pip", "1.0+local", "1.1", null],
    ["maven", "1.2.3", "1.2.4", null],
    [null, "1.2.3", "2.0.0", null],
  ];
  for (const [eco, from, to, expected] of rows) {
    test(`${String(eco)}: ${String(from)} → ${to} = ${String(expected)}`, () => {
      expect(bumpJump(eco, from, to)).toBe(expected);
    });
  }
});

describe("isFixedByBump (fixed_version, possibly a comma list)", () => {
  const rows: ReadonlyArray<
    readonly [
      eco: string | null,
      fixed: string,
      from: string | null,
      to: string,
      expected: boolean | null,
    ]
  > = [
    // Single fixed version: from < f <= to.
    ["npm", "1.2.4", "1.2.3", "1.2.4", true],
    ["npm", "1.2.4", "1.2.3", "1.3.0", true],
    ["npm", "1.2.4", "1.2.3", "1.2.3", false],
    ["npm", "1.5.0", "1.2.3", "1.4.0", false],
    // f must be strictly above from (already fixed at from is not "fixed by this bump").
    ["npm", "1.2.3", "1.2.3", "1.3.0", false],
    ["npm", "1.0.0", "1.2.3", "1.3.0", false],
    // Trivy comma lists: ANY listed version in range.
    ["npm", "1.2.9, 2.0.1", "2.0.0", "2.0.1", true],
    ["npm", "1.2.9, 2.0.1", "1.2.0", "1.2.9", true],
    ["npm", "1.2.9, 2.0.1", "1.3.0", "2.0.0", false],
    ["npm", "1.2.9,2.0.1", "2.0.0", "2.1.0", true],
    // Some listed versions unreadable, the rest decide.
    ["npm", ">=2.0.0, 1.2.9", "1.2.0", "1.2.9", true],
    // ...but a list with an unreadable entry and no readable fix is a Gap:
    // the unreadable entry could be the fix.
    ["npm", ">=2.0.0, 1.2.9", "1.3.0", "1.4.0", null],
    ["npm", "garbage, 1.0.0", "1.2.0", "2.0.0", null],
    ["npm", "garbage, 1.5.0", "1.2.0", "2.0.0", true],
    ["npm", ", 1.0.0", "1.2.0", "2.0.0", null],
    // Every entry readable, none in range → false.
    ["npm", "1.0.0, 3.0.0", "1.2.0", "2.0.0", false],
    // Every listed version unreadable → null (a Gap).
    ["npm", ">=2.0.0", "1.2.0", "2.0.0", null],
    ["npm", "", "1.2.0", "2.0.0", null],
    ["npm", " , ", "1.2.0", "2.0.0", null],
    // from null, or from/to unreadable → null.
    ["npm", "1.2.4", null, "1.3.0", null],
    ["npm", "1.2.4", "a1b2c3d", "1.3.0", null],
    ["npm", "1.2.4", "1.2.3", "^1.3.0", null],
    // Other ecosystems.
    ["pip", "2.0.post1", "2.0", "2.0.post1", true],
    ["pypi", "1.0.dev1, 1.0rc1", "1.0a1", "1.0", true],
    [
      "gomod",
      "v0.0.0-20200101000000-aaaaaaaaaaaa",
      "v0.0.0-20191109021931-daa7c04131f5",
      "v0.1.0",
      true,
    ],
    ["maven", "1.2.4", "1.2.3", "1.2.4", null],
    [null, "1.2.4", "1.2.3", "1.2.4", null],
  ];
  for (const [eco, fixed, from, to, expected] of rows) {
    test(`${String(eco)}: fixed ${JSON.stringify(fixed)}, ${String(from)} → ${to} = ${String(expected)}`, () => {
      expect(isFixedByBump(eco, fixed, from, to)).toBe(expected);
    });
  }
});

describe("linear-time parsing", () => {
  test("long adversarial strings are rejected quickly", () => {
    const n = 200_000;
    const inputs = [
      `${"1.".repeat(n)}x`,
      `${"1".repeat(n)}!`,
      `1.0${".post1".repeat(n)}`,
      `1.0${"a".repeat(n)}`,
      `${"0".repeat(n)}1`,
      `v${"1.0-".repeat(n)}`,
      `${"1.0.0-".repeat(n)}+`,
      `${"1, ".repeat(n)}x`,
    ];
    const start = performance.now();
    for (const s of inputs) {
      for (const eco of ["npm", "cargo", "gomod", "pip"]) {
        compareVersions(eco, s, "1.0.0");
        compareVersions(eco, "v1.0.0", s);
        bumpJump(eco, s, s);
      }
      isFixedByBump("pip", s, "1.0", "2.0");
    }
    expect(performance.now() - start).toBeLessThan(2000);
  });

  test("a long valid from/to with a long list is bounded (parsed once, capped)", () => {
    const longFrom = `1${".1".repeat(20_000)}`;
    const capFrom = `1${".1".repeat(63)}`; // 127 characters: readable
    const list50 = Array.from({ length: 50 }, () => capFrom).join(", ");
    const start = performance.now();
    expect(isFixedByBump("pip", `${"1, ".repeat(20_000)}1`, longFrom, "2")).toBeNull();
    expect(isFixedByBump("pip", "1, 1", longFrom, "2")).toBeNull();
    for (let k = 0; k < 200; k++) {
      expect(isFixedByBump("pip", list50, capFrom, "2")).toBe(false);
    }
    expect(performance.now() - start).toBeLessThan(2000);
  });
});

describe("caps", () => {
  test("a version longer than 128 characters is unreadable in every ecosystem", () => {
    const pip128 = `1${".0".repeat(63)}1`; // 128 characters
    const pip129 = `${pip128}0`;
    expect(pip128).toHaveLength(128);
    expect(compareVersions("pip", pip128, "1")).toBe(1);
    expect(compareVersions("pip", pip129, "1")).toBeNull();
    const npm128 = `1.0.0-${"a".repeat(122)}`;
    expect(npm128).toHaveLength(128);
    expect(compareVersions("npm", npm128, "1.0.0")).toBe(-1);
    expect(compareVersions("npm", `${npm128}a`, "1.0.0")).toBeNull();
    expect(compareVersions("cargo", `${npm128}a`, "1.0.0")).toBeNull();
    const go128 = `v1.0.0-${"a".repeat(121)}`;
    expect(go128).toHaveLength(128);
    expect(compareVersions("gomod", go128, "v1.0.0")).toBe(-1);
    expect(compareVersions("gomod", `${go128}a`, "v1.0.0")).toBeNull();
    expect(bumpJump("pip", "1", pip129)).toBeNull();
    expect(isFixedByBump("pip", "1.5", "1", pip129)).toBeNull();
    expect(isFixedByBump("pip", pip129, "1", "2")).toBeNull();
  });

  test("a fixed_version list with more than 50 entries is unreadable", () => {
    const list = (n: number): string => Array.from({ length: n }, (_, k) => `1.0.${k}`).join(",");
    expect(isFixedByBump("npm", list(50), "1.0.10", "1.0.11")).toBe(true);
    expect(isFixedByBump("npm", list(51), "1.0.10", "1.0.11")).toBeNull();
  });

  test("semver numeric pre-release identifiers above MAX_SAFE_INTEGER are unreadable", () => {
    expect(compareVersions("npm", "1.0.0-9007199254740993", "1.0.0-9007199254740992")).toBeNull();
    expect(compareVersions("npm", "1.0.0-rc.9007199254740992", "1.0.0-rc.1")).toBeNull();
    expect(compareVersions("gomod", "v1.0.0-9007199254740993", "v1.0.0")).toBeNull();
    expect(compareVersions("npm", "1.0.0-9007199254740991", "1.0.0-9007199254740990")).toBe(1);
    expect(compareVersions("npm", "9007199254740992.0.0", "1.0.0")).toBeNull();
    // An alphanumeric identifier with many digits (a Go pseudo-version) is unaffected.
    expect(compareVersions("gomod", "v0.0.0-20191109021931999999-daa7c04131f5", "v0.0.1")).toBe(-1);
  });
});
