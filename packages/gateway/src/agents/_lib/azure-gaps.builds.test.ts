import type { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { freshBuilds, freshProjectBuilds } from "../../connectors/azure-devops/build-cursor.ts";
import { type AdoCursor, encodeCursor, freshCursor } from "../../connectors/azure-devops/cursor.ts";
import { freshProjectPrs, freshPrs } from "../../connectors/azure-devops/pr-cursor.ts";
import { transitionHealth } from "../../connectors/health.ts";
import { parseDoraRepoUrn } from "../../metrics/dora-config.ts";
import { setSchedulerCursor, upsertSchedulerRegistration } from "../../sync/scheduler-store.ts";
import { markSynced } from "../../testing/briefing-fixtures.ts";
import { openMemoryIndexDatabase } from "../../testing/bun-test-support.ts";
import { azureBuildsUnknown, azureGaps, azureRepoNote } from "./azure-gaps.ts";

const NOW = Date.UTC(2026, 11, 30, 8);
let db: Database;
beforeEach(() => {
  db = openMemoryIndexDatabase();
});
afterEach(() => db.close());

type Trouble = "failed" | "not_allowed";
const read = { done: true, readAt: NOW };

function project(name: string, trouble: { builds?: Trouble; prs?: Trouble; unread?: true } = {}) {
  const builds = { ...freshProjectBuilds(), ...read, trouble: trouble.builds };
  return {
    id: name,
    name,
    ...read,
    prs: { ...freshProjectPrs(), ...read, trouble: trouble.prs },
    builds: trouble.unread === true ? freshProjectBuilds() : builds,
  };
}

function connected(over: Partial<AdoCursor> = {}): void {
  markSynced(db, "azure_devops", NOW);
  upsertSchedulerRegistration(db, "azure_devops", 900_000, NOW, false);
  const state = {
    ...freshCursor("me@acme", 0),
    projects: [project("Payments"), project("Web")],
    ...over,
  };
  setSchedulerCursor(db, "azure_devops", encodeCursor(state));
}

const NO_BUILDS = { builds: { ...freshBuilds(null), refused: true } };
const NO_CODE = { prs: { ...freshPrs(null), refused: true } };
const API = [parseDoraRepoUrn("azure_devops:acme/Payments/API")];
const SHOP = [parseDoraRepoUrn("github:acme/shop")];
const BUILDS = { pullRequests: false, builds: true };
const BOTH = { pullRequests: true, builds: true };

const note = (repos = API, parts = BUILDS): string | null => azureRepoNote(db, repos, parts);

describe("builds that Azure DevOps could not give", () => {
  test("nothing when it is not connected, and nothing when all was read", () => {
    expect(note()).toBeNull();
    expect(note(SHOP)).toBeNull();
    connected();
    expect(note()).toBeNull();
    expect(note(SHOP)).toBeNull();
    expect(azureGaps(db, BOTH)).toEqual([]);
  });

  test("a number made of pull requests is not told of builds, nor the other way round", () => {
    connected(NO_BUILDS);
    expect(note(API, { pullRequests: true, builds: false })).toBeNull();
    expect(note()).toBe("Azure DevOps: the token lacks Build (Read), so no builds are read.");
    connected(NO_CODE);
    expect(note()).toBeNull();
  });

  test("a trouble of both parts is said once, two different ones apart", () => {
    connected({ ...NO_BUILDS, ...NO_CODE });
    expect(note(API, BOTH)).toBe(
      "Azure DevOps: the token lacks Code (Read) and Build (Read), so no pull requests and builds are read.",
    );
    connected({ projects: [project("Payments", { builds: "failed", prs: "failed" })] });
    expect(note(API, BOTH)).toBe(
      "Azure DevOps: the last read of the pull requests and builds of Payments failed, so the newest may be missing here.",
    );
    connected({ projects: [project("Payments", { builds: "not_allowed", prs: "failed" })] });
    expect(note(API, BOTH)).toBe(
      "Azure DevOps: the token may not read the builds of Payments, so they are missing here. The last read of the pull requests of Payments failed, so the newest may be missing here.",
    );
  });

  test("a repository in another organization, and one in a project that is not read", () => {
    connected();
    expect(note([parseDoraRepoUrn("azure_devops:other/p/r")], BOTH)).toContain(
      "so the pull requests and builds of other/p/r are missing here.",
    );
    expect(note([parseDoraRepoUrn("azure_devops:acme/secret/r")])).toContain(
      "so its builds are missing here.",
    );
  });

  test("a report over everything names what is missing", () => {
    connected(NO_BUILDS);
    expect(azureGaps(db, BOTH)).toEqual([
      {
        category: "missing_connector",
        detail: "Azure DevOps: the token lacks Build (Read), so no builds are read.",
        remediation:
          "Create a token that also has Build (Read), then run `nimbus connector auth azure_devops`.",
      },
    ]);
  });
});

describe("a last sync that failed, beside what is missing anyway", () => {
  const FAILED_SYNC = (what: string): string =>
    `the last sync failed, so the newest ${what} may be missing here.`;
  const expired = (over: Partial<AdoCursor>): void => {
    connected(over);
    transitionHealth(db, "azure_devops", { type: "unauthenticated" });
  };
  const details = (parts: Parameters<typeof azureGaps>[1]): string[] =>
    azureGaps(db, parts).map((gap) => gap.detail);

  test("a right the token never had does not hide it, and what is not read at all is not named again", () => {
    expired(NO_BUILDS);
    expect(details({ tickets: true, ...BOTH })).toEqual([
      "Azure DevOps: the token lacks Build (Read), so no builds are read.",
      `Azure DevOps: ${FAILED_SYNC("tickets and pull requests")}`,
    ]);
    expect(note(API, BOTH)).toBe(
      "Azure DevOps: the token lacks Build (Read), so no builds are read. The last sync failed, so the newest pull requests may be missing here.",
    );
    expect(note()).toBe("Azure DevOps: the token lacks Build (Read), so no builds are read.");
    expect(note(SHOP)).toBe(
      "Azure DevOps: if it builds acme/shop, those builds are missing here: the token lacks Build (Read).",
    );
  });

  test("a mistyped project name does not hide it either", () => {
    expired({ missing: ["Paymnets"] });
    expect(details({ tickets: true })).toEqual([
      "Azure DevOps: [azure_devops] in nimbus.toml lists Paymnets, and no project of that name was found.",
      `Azure DevOps: ${FAILED_SYNC("tickets")}`,
    ]);
  });

  test("nor does a trouble of another project's builds, for code on GitHub", () => {
    expired({ projects: [project("Payments", { builds: "not_allowed" })] });
    expect(note(SHOP)).toEndWith(
      "the token may not read the builds of Payments; the last sync failed.",
    );
  });

  test("it says nothing of a repository that is not read at all, nor beside what is kept for good", () => {
    expired({});
    expect(note([parseDoraRepoUrn("azure_devops:other/p/r")])).not.toContain("last sync");
    expired(NO_BUILDS);
    expect(note(API, { ...BOTH, lasting: true } as typeof BOTH)).not.toContain("last sync");
  });
});

describe("code on GitHub, which any project may build", () => {
  test.each<[Partial<AdoCursor>, string]>([
    [NO_BUILDS, "are missing here: the token lacks Build (Read)."],
    [
      { projects: [project("Payments"), project("Web", { builds: "not_allowed" })] },
      "may be missing here: the token may not read the builds of Web.",
    ],
    [
      { projects: [project("Payments", { builds: "failed" }), project("Web", { unread: true })] },
      "may be missing here: the last read of the builds of Payments failed; the builds of Web are not read to their end yet.",
    ],
    [{ refused: "x" }, "may be missing here: [azure_devops] in nimbus.toml is refused."],
    [{ projects: [] }, "may be missing here: it is not known which projects were read."],
  ])("%#: it is said with the condition", (state, end) => {
    connected(state);
    expect(note(SHOP)).toBe(`Azure DevOps: if it builds acme/shop, those builds ${end}`);
  });

  test("a last sync that failed", () => {
    connected();
    transitionHealth(db, "azure_devops", { type: "unauthenticated" });
    expect(note(SHOP)).toBe(
      "Azure DevOps: if it builds acme/shop, those builds may be missing here: the last sync failed.",
    );
  });

  test("pull requests on GitHub are not Azure DevOps's to give", () => {
    connected({ ...NO_CODE, projects: [project("Payments", { prs: "failed" })] });
    expect(note(SHOP, BOTH)).toBeNull();
    connected(NO_BUILDS);
    expect(note(SHOP, { pullRequests: true, builds: false })).toBeNull();
  });

  test("a service with code in both places: the one that is sure comes first", () => {
    connected(NO_BUILDS);
    expect(note([...SHOP, ...API])).toBe(
      "Azure DevOps: the token lacks Build (Read), so no builds are read. If it builds acme/shop, those builds are missing here: the token lacks Build (Read).",
    );
  });
});

describe("whether a missing build means anything", () => {
  test("not when the builds of a repository in Azure Repos were not all read", () => {
    connected();
    expect(azureBuildsUnknown(db, API)).toBe(false);
    connected({ projects: [project("Payments", { builds: "failed" })] });
    expect(azureBuildsUnknown(db, API)).toBe(true);
  });

  test("more than a hundred running ones hide no success", () => {
    connected({ builds: { ...freshBuilds(null), runningCapped: true } });
    expect(azureBuildsUnknown(db, API)).toBe(false);
  });

  test("for code on GitHub the warning stays", () => {
    connected(NO_BUILDS);
    expect(azureBuildsUnknown(db, SHOP)).toBe(false);
  });
});
