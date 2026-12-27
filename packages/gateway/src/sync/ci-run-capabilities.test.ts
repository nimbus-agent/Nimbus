import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, setSystemTime, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { resetLayeredConfigsForTests } from "../config/layered-config.ts";
import { upsertIndexedItem } from "../index/item-store.ts";
import { LocalIndex } from "../index/local-index.ts";
import {
  buildCiRunSyncCapabilities,
  refusingCiRunSyncCapabilities,
} from "./ci-run-capabilities.ts";

const HUB = "https://github.com";
const GHE = "https://ghe.example.com";
let db: Database;
let dir: string;

beforeEach(() => {
  db = new Database(":memory:");
  LocalIndex.ensureSchema(db);
  dir = mkdtempSync(join(tmpdir(), "nimbus-ci-caps-"));
});
afterEach(() => {
  setSystemTime();
  db.close();
  resetLayeredConfigsForTests();
  rmSync(dir, { recursive: true, force: true });
});

function store(externalId: string, origin = HUB): void {
  upsertIndexedItem(db, {
    service: "github_actions",
    type: "ci_run",
    externalId,
    title: externalId,
    url: `${origin}/${externalId}`,
    modifiedAt: 1,
    metadata: {},
    syncedAt: 2,
  });
}

const caps = (configDir?: string) =>
  buildCiRunSyncCapabilities(db, "github_actions", configDir === undefined ? {} : { configDir });

describe("stored CI runs", () => {
  test("lists each repository once, in its own spelling, and only those of the instance", () => {
    for (const id of ["a/b#run-1", "a/b#run-2", "a/b-c#run-1", "A/b#run-7", "no-mark"]) store(id);
    store("in/house#run-1", GHE);
    expect(caps().ciRunRepos(HUB).toSorted()).toEqual(["A/b", "a/b", "a/b-c"]);
    expect(caps().ciRunRepos(GHE)).toEqual(["in/house"]);
  });

  test("a repository counts for an instance with one run there between those of another", () => {
    store("a/b#run-1", GHE);
    store("a/b#run-2");
    store("a/b#run-3", GHE);
    expect(caps().ciRunRepos(HUB)).toEqual(["a/b"]);
  });

  test("a repository with none on the instance is not read through again within the hour", () => {
    store("a/b#run-1", GHE);
    store("a/b#run-3", GHE);
    expect(caps().ciRunRepos(HUB)).toEqual([]);
    store("a/b#run-2");
    expect(caps().ciRunRepos(HUB)).toEqual([]);
    setSystemTime(new Date(Date.now() + 3_600_001));
    expect(caps().ciRunRepos(HUB)).toEqual(["a/b"]);
  });

  test("reads one repository's runs, or all, a slice at a time", () => {
    for (const id of ["a/b#run-1", "a/b#run-2", "a/b#run-3", "a/b-c#run-1"]) store(id);
    const ids = (repoFull: string | undefined, after: string, limit: number): string[] =>
      caps()
        .ciRunsAfter({ ...(repoFull === undefined ? {} : { repoFull }), after, limit })
        .map((r) => r.externalId);
    expect(ids("a/b", "", 2)).toEqual(["a/b#run-1", "a/b#run-2"]);
    expect(ids("a/b", "a/b#run-2", 2)).toEqual(["a/b#run-3"]);
    expect(ids("a/b", "a/b#run-3", 2)).toEqual([]);
    expect(ids(undefined, "", 10)).toHaveLength(4);
  });
});

describe("the repositories the owner named", () => {
  test("nobody knows without a config folder, or with a config that cannot be read", () => {
    expect(caps().githubNamedRepos()).toBeNull();
    // A folder where the file should be: it exists and cannot be read.
    mkdirSync(join(dir, "nimbus.toml"));
    expect(caps(dir).githubNamedRepos()).toBeNull();
  });

  test("no config file at all names nothing", () => {
    expect(caps(dir).githubNamedRepos()?.("a/b")).toBe(false);
  });

  test("the whole name counts, in any case; a part of a longer one does not", () => {
    writeFileSync(
      join(dir, "nimbus.toml"),
      '[github]\nwatch_repos = ["Acme/App", "acme/lib.js"]\n',
    );
    const named = caps(dir).githubNamedRepos();
    expect(named?.("acme/app")).toBe(true);
    expect(named?.("acme/lib")).toBe(false);
    expect(named?.("me/app")).toBe(false);
  });

  test("a clone address and the end of a sentence count too", () => {
    writeFileSync(
      join(dir, "nimbus.toml"),
      'about = "we run acme/api."\nurl = "https://github.com/acme/app.git"\nx = "acme/lib.github.io"\n',
    );
    const named = caps(dir).githubNamedRepos();
    expect(named?.("acme/api")).toBe(true);
    expect(named?.("acme/app")).toBe(true);
    expect(named?.("acme/lib")).toBe(false);
  });

  test("a stored service names its repositories without the config", () => {
    upsertIndexedItem(db, {
      service: "nimbus",
      type: "service",
      externalId: "service:web",
      title: "web",
      modifiedAt: 1,
      metadata: { repos: ["github:acme/web"] },
      syncedAt: 1,
    });
    expect(caps(dir).githubNamedRepos()?.("Acme/Web")).toBe(true);
  });
});

test("only the GitHub Actions sync has them", () => {
  const other = buildCiRunSyncCapabilities(db, "circleci");
  const refused = refusingCiRunSyncCapabilities((what) => {
    throw new Error(`${what} refused`);
  });
  for (const c of [other, refused]) {
    expect(() => c.ciRunRepos(HUB)).toThrow("ciRunRepos");
    expect(() => c.ciRunsAfter({ after: "", limit: 1 })).toThrow("ciRunsAfter");
    expect(() => c.githubPrBranches("a/b", HUB)).toThrow("githubPrBranches");
    expect(() => c.githubNamedRepos()).toThrow("githubNamedRepos");
  }
});
