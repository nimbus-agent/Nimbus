// Regression tests for the slice 7 review fixes (PR #2449): imports kept to their own ecosystem, the full file path
// for the owner lookup, an over-long version that stays unreadable, a maintenance PR the budget never reached, and
// the manifests still named when a linked checkout has no import data.

import type { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";

import { buildDepsUpdateFixture } from "./__fixtures__/deps-brief-fixture.ts";
import {
  bump,
  codeImport,
  dependencyItem,
  freshDb,
  linkRoot,
  NOW,
  ownFile,
  pr,
} from "./__fixtures__/deps-seed.ts";
import { assembleDepsUpdate } from "./deps-assemble.ts";
import { sqlDepsReaders } from "./deps-queries.ts";
import { importsSection } from "./deps-sections.ts";
import type { DepsBump, DepsUpdateResult } from "./deps-types.ts";
import { bumpLines } from "./render/deps-update-sections.ts";

const readers = (db: Database) => sqlDepsReaders(db, { projectRepos: {} });

const redis = (ecosystem: string): DepsBump => ({
  bot: "dependabot",
  ecosystem,
  package: "redis",
  from: "4.0.0",
  to: "5.0.0",
  manifestPath: null,
  sourceRepoUrl: null,
});

const files = (db: Database, b: DepsBump): string[] => {
  const { section } = importsSection(readers(db), b, "acme/pay");
  return section.status === "searched" ? section.files.map((f) => f.path) : [];
};

const assembled = async (db: Database, nowMs: () => number = () => NOW) => {
  const r: DepsUpdateResult = await assembleDepsUpdate(db, {
    projectRepos: {},
    nowMs,
    deadlineMs: NOW + 15_000,
    readAtMs: NOW,
  });
  if (!r.ok) throw new Error(r.message);
  return r;
};

describe("§1 imports: each ecosystem counts only its own sources", () => {
  test("an npm bump never counts a Python import of the same name, nor a pip bump a TypeScript one", () => {
    const db = freshDb();
    linkRoot(db, "/src/pay", "github:acme/pay");
    codeImport(db, "/src/pay", "app.py", ["redis"]);
    codeImport(db, "/src/pay", "src/cache.ts", ["redis"]);
    expect(files(db, redis("npm"))).toEqual(["src/cache.ts"]);
    expect(files(db, redis("pip"))).toEqual(["app.py"]);
  });

  test("a path longer than the text cap still finds its owner (the lookup is exact)", () => {
    const db = freshDb();
    linkRoot(db, "/src/pay", "github:acme/pay");
    const long = `src/${"d/".repeat(200)}cache.ts`;
    codeImport(db, "/src/pay", long, ["redis"]);
    ownFile(db, "/src/pay", long, "Dana");
    const { section } = importsSection(readers(db), redis("npm"), "acme/pay");
    expect(section.status === "searched" && section.files[0]?.owner).toBe("Dana");
  });
});

describe("an over-long version is never read as a shorter one", () => {
  test("its head is kept with a trailing ellipsis, and no jump is computed from it", async () => {
    const db = freshDb();
    const to = `${"0".repeat(125)}1.0junk`;
    pr(db, { id: "p", number: 1, bumps: [bump({ ecosystem: "pip", from: "0.9", to })] });
    const r = await assembled(db);
    const b = r.prs[0]?.bumps[0];
    expect(b?.bump.to.endsWith("…")).toBe(true);
    expect(b?.bump.to.length).toBe(128);
    expect(b?.jump).toBeNull();
  });
});

describe("the time budget", () => {
  test("a maintenance PR the budget never reached is still listed in Gaps, with no count", async () => {
    const db = freshDb();
    pr(db, { id: "m", number: 7, bumps: null, kind: "maintenance" });
    const r = await assembled(db, () => NOW + 20_000);
    expect(r.prs[0]?.reached).toBe(false);
    expect(r.gaps.filter((g) => g.code === "budget").map((g) => [g.subject, g.count])).toEqual([
      ["acme/pay#7", null],
    ]);
  });
});

describe("§1 rendering: a linked checkout with no import data", () => {
  test("still names the manifests that declare the package", () => {
    const db = freshDb();
    linkRoot(db, "/src/pay", "github:acme/pay");
    dependencyItem(db, "/src/pay", "package.json", "redis");
    const { section } = importsSection(readers(db), redis("npm"), "acme/pay");
    expect(section.status === "searched" && section.linkedRootsHaveImportData).toBe(false);
    const base = buildDepsUpdateFixture().prs[0]?.bumps[0];
    if (base === undefined) throw new Error("fixture has a bump");
    const text = bumpLines({ ...base, imports: section }, "acme/pay").join("\n");
    expect(text).toContain("the linked checkout has no import data indexed.");
    expect(text).toContain("Declared in package.json.");
  });
});
