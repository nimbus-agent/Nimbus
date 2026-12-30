import type { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { freshProjectBuilds } from "../../connectors/azure-devops/build-cursor.ts";
import { type AdoCursor, encodeCursor, freshCursor } from "../../connectors/azure-devops/cursor.ts";
import { freshProjectPrs, freshPrs } from "../../connectors/azure-devops/pr-cursor.ts";
import { type HealthEvent, transitionHealth } from "../../connectors/health.ts";
import { dbRun } from "../../db/write.ts";
import type { ParsedDoraRepoUrn } from "../../metrics/dora-config.ts";
import { upsertSchedulerRegistration } from "../../sync/scheduler-store.ts";
import { markSynced } from "../../testing/briefing-fixtures.ts";
import { openMemoryIndexDatabase } from "../../testing/bun-test-support.ts";
import { azureGaps, azureRepoNote } from "./azure-gaps.ts";
import { buildMorningBriefing } from "./briefing-build.ts";

const NOW = Date.UTC(2026, 11, 30, 8);
let db: Database;
beforeEach(() => {
  db = openMemoryIndexDatabase();
});
afterEach(() => db.close());

const PAY = {
  id: "p1",
  name: "Payments",
  done: true,
  readAt: NOW,
  prs: { ...freshProjectPrs(), readAt: NOW },
  builds: { ...freshProjectBuilds(), readAt: NOW },
};
const WEB = {
  id: "p2",
  name: "Web",
  done: true,
  readAt: NOW,
  prs: { ...freshProjectPrs(), readAt: NOW },
  builds: { ...freshProjectBuilds(), readAt: NOW },
};

/** Azure DevOps connected, after a run that left this behind. */
function connected(over: Partial<AdoCursor> | string = {}): void {
  markSynced(db, "azure_devops", NOW);
  upsertSchedulerRegistration(db, "azure_devops", 900_000, NOW, false);
  const cursor =
    typeof over === "string"
      ? over
      : encodeCursor({
          ...freshCursor("me@acme", 0),
          projectsAt: NOW,
          projects: [PAY, WEB],
          ...over,
        });
  dbRun(db, "UPDATE scheduler_state SET cursor = ? WHERE service_id = 'azure_devops'", [cursor]);
}

const details = (): string[] => azureGaps(db, { tickets: true }).map((g) => g.detail);

describe("what Azure DevOps could not read", () => {
  test("nothing when it is not connected, and nothing when everything was read", () => {
    expect(details()).toEqual([]);
    connected();
    expect(details()).toEqual([]);
  });

  test("a token that may not read one project, and one that failed", () => {
    connected({
      projects: [
        { ...PAY, trouble: "not_allowed" },
        { ...WEB, trouble: "failed" },
      ],
    });
    expect(details()).toEqual([
      "Azure DevOps: the token may not read the tickets of Payments, so they are missing here.",
      "Azure DevOps: the last read of Web failed, so its newest tickets may be missing here.",
    ]);
  });

  test("many projects are counted, not listed", () => {
    connected({
      projects: Array.from({ length: 9 }, (_, i) => ({
        id: `p${String(i)}`,
        name: `P${String(i)}`,
        done: true,
        prs: freshProjectPrs(),
        builds: freshProjectBuilds(),
        trouble: "not_allowed" as const,
      })),
    });
    expect(details()[0]).toContain("P0, P1, P2, P3, P4 and 4 more");
  });

  test("a listed project that does not exist", () => {
    connected({ missing: ["Paymnets"] });
    expect(details()).toEqual([
      "Azure DevOps: [azure_devops] in nimbus.toml lists Paymnets, and no project of that name was found.",
    ]);
  });

  test("a refused setting", () => {
    connected({ refused: "[azure_devops].projects must be a list of strings" });
    expect(details()).toEqual([
      "Azure DevOps: [azure_devops] in nimbus.toml is refused, so no tickets are read until it is corrected.",
    ]);
  });

  test("more tickets than one question answers, for a report on my own work only", () => {
    connected({ mineCapped: true });
    expect(details()).toEqual([]);
    expect(azureGaps(db, { tickets: true, mine: true }).map((g) => g.detail)).toEqual([
      "Azure DevOps: more than 200 tickets are assigned to you in one project; older ones may be missing here.",
    ]);
  });

  test.each<[string, HealthEvent]>([
    ["once", { type: "transient_error", error: "x", attempt: 1 }],
    ["again and again", { type: "persistent_error", error: "x" }],
    ["at the sign-in", { type: "unauthenticated" }],
  ])("a last run that failed as a whole, %s", (_name, event) => {
    connected();
    transitionHealth(db, "azure_devops", event);
    expect(details()).toEqual([
      "Azure DevOps: the last sync failed, so the newest tickets may be missing here.",
    ]);
  });

  test("a first run that could not even list the projects", () => {
    connected({ projects: [] });
    expect(details()).toEqual([
      "Azure DevOps: it is not known which projects were read, so tickets may be missing here.",
    ]);
  });

  test("a first round that is still going on names what is not read yet", () => {
    connected({
      projects: [
        PAY,
        {
          id: "p2",
          name: "Web",
          done: false,
          prs: freshProjectPrs(),
          builds: freshProjectBuilds(),
        },
      ],
    });
    expect(details()).toEqual([
      "Azure DevOps: Web is not read to its end yet, so tickets are missing here.",
    ]);
  });

  test("not read yet, or a memory that cannot be read", () => {
    connected("damaged");
    expect(details()).toEqual([
      "Azure DevOps: it is not known which projects were read, so tickets may be missing here.",
    ]);
  });
});

describe("where it is said", () => {
  const said = (gaps: readonly { detail: string }[]): boolean =>
    gaps.some((g) => g.detail.includes("may not read the tickets of Payments"));

  test("in the morning briefing's tickets", () => {
    connected({ projects: [{ ...PAY, trouble: "not_allowed" }, WEB] });
    const brief = buildMorningBriefing({
      db,
      nowMs: NOW,
      tz: "UTC",
      gatewayZone: "UTC",
      sections: ["tickets"],
      selfPersonId: "p1",
      serviceConfigs: [],
      staleAfterDays: 90,
    });
    expect(said(brief.gaps)).toBe(true);
  });
});

/** The state of one part of both projects, with everything else well. */
const prs = (over: Partial<AdoCursor["prs"]>) => ({ prs: { ...freshPrs(null), ...over } });
const troubled = (trouble: "failed" | "not_allowed") => ({
  ...PAY,
  prs: { ...freshProjectPrs(), readAt: NOW, trouble },
});

describe("what Azure DevOps could not read of the pull requests", () => {
  const said = (): string[] => azureGaps(db, { pullRequests: true }).map((g) => g.detail);

  test("nothing when it is not connected, and nothing when everything was read", () => {
    expect(said()).toEqual([]);
    connected();
    expect(said()).toEqual([]);
  });

  test("a token without the right to read code is said once, whatever else is open", () => {
    connected({
      projects: [{ ...PAY, prs: freshProjectPrs(), builds: freshProjectBuilds() }, WEB],
      ...prs({ refused: true }),
    });
    expect(said()).toEqual([
      "Azure DevOps: the token lacks Code (Read), so no pull requests are read.",
    ]);
  });

  test.each([
    [
      { projects: [troubled("not_allowed"), WEB] },
      "the token may not read the pull requests of Payments, so they are missing here.",
    ],
    [
      { projects: [troubled("failed"), WEB] },
      "the last read of the pull requests of Payments failed, so the newest may be missing here.",
    ],
    [
      { projects: [{ ...PAY, prs: freshProjectPrs(), builds: freshProjectBuilds() }, WEB] },
      "the pull requests of Payments are not read to their end yet, so some are missing here.",
    ],
    [
      prs({ openCapped: true }),
      "there are more than 1,000 open pull requests, and only 1,000 are read, so some are missing here.",
    ],
  ])("%#: it is named", (state, detail) => {
    connected(state);
    expect(said()).toEqual([`Azure DevOps: ${detail}`]);
  });

  test("what stops both parts is said once for both", () => {
    connected({ refused: "unknown key" });
    const both = azureGaps(db, { tickets: true, pullRequests: true });
    expect(both.map((g) => g.detail)).toEqual([
      "Azure DevOps: [azure_devops] in nimbus.toml is refused, so no tickets and pull requests are read until it is corrected.",
    ]);
  });

  test("a last sync that failed", () => {
    connected();
    transitionHealth(db, "azure_devops", { type: "unauthenticated" });
    expect(said()).toEqual([
      "Azure DevOps: the last sync failed, so the newest pull requests may be missing here.",
    ]);
  });
});

const PRS = { pullRequests: true, builds: false };

describe("the note beside a service's number", () => {
  const repo = (providerId: string, provider = "azure_devops"): ParsedDoraRepoUrn =>
    ({ provider, providerId }) as ParsedDoraRepoUrn;
  const api = repo("acme/payments/api");

  test("none for a service without an Azure repository, whatever is wrong", () => {
    connected(prs({ refused: true }));
    expect(azureRepoNote(db, [repo("acme/api", "github")], PRS)).toBeNull();
    expect(azureRepoNote(db, [], PRS)).toBeNull();
  });

  test("none when Azure DevOps is not connected, and none when all is well", () => {
    expect(azureRepoNote(db, [api], PRS)).toBeNull();
    connected();
    expect(azureRepoNote(db, [api], PRS)).toBeNull();
  });

  test("for what is kept for good, only what lasts", () => {
    connected({ projects: [troubled("failed"), WEB] });
    expect(azureRepoNote(db, [api], { ...PRS, lasting: true })).toBeNull();
    connected({ projects: [troubled("not_allowed"), WEB] });
    expect(azureRepoNote(db, [api], { ...PRS, lasting: true })).toContain("may not read");
  });

  test("another project's trouble is not this service's", () => {
    connected({ projects: [PAY, { ...troubled("failed"), id: "p2", name: "Web" }] });
    expect(azureRepoNote(db, [api], PRS)).toBeNull();
    expect(azureRepoNote(db, [repo("acme/web/site")], PRS)).toContain(
      "pull requests of Web failed",
    );
  });

  test("a project whose name needs encoding is recognized", () => {
    connected({ projects: [{ ...troubled("failed"), name: "Caf\u00e9 Team" }] });
    expect(azureRepoNote(db, [repo("acme/caf%C3%A9%20team/api")], PRS)).toContain(
      "Caf\u00e9 Team failed",
    );
  });

  test("a repository in another organization, and a project that is not read", () => {
    connected();
    expect(azureRepoNote(db, [repo("other/payments/api")], PRS)).toBe(
      "Azure DevOps: Nimbus is signed in to the organization acme, so the pull requests of other/payments/api are missing here.",
    );
    expect(azureRepoNote(db, [api, repo("acme/secret/api")], PRS)).toBe(
      "Azure DevOps: acme/secret/api is in a project that Nimbus does not read, so its pull requests are missing here.",
    );
  });

  test.each([
    [prs({ refused: true }), "the token lacks Code (Read), so no pull requests are read."],
    [prs({ openCapped: true }), "more than 1,000 open pull requests"],
    [{ refused: "x" }, "is refused, so no pull requests are read until it is corrected."],
    ["damaged", "it is not known which projects were read, so pull requests may be missing here."],
  ])("%#: what concerns every repository", (state, text) => {
    connected(state);
    expect(azureRepoNote(db, [api], PRS)).toContain(text);
  });
});
