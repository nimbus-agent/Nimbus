import type { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { type AdoCursor, encodeCursor, freshCursor } from "../../connectors/azure-devops/cursor.ts";
import { freshProjectPrs } from "../../connectors/azure-devops/pr-cursor.ts";
import { type HealthEvent, transitionHealth } from "../../connectors/health.ts";
import { dbRun } from "../../db/write.ts";
import { upsertSchedulerRegistration } from "../../sync/scheduler-store.ts";
import { markSynced } from "../../testing/briefing-fixtures.ts";
import { openMemoryIndexDatabase } from "../../testing/bun-test-support.ts";
import { azureTicketGaps } from "./azure-ticket-gaps.ts";
import { buildMorningBriefing } from "./briefing-build.ts";

const NOW = Date.UTC(2026, 11, 30, 8);
let db: Database;
beforeEach(() => {
  db = openMemoryIndexDatabase();
});
afterEach(() => db.close());

const PAY = { id: "p1", name: "Payments", done: true, readAt: NOW, prs: freshProjectPrs() };
const WEB = { id: "p2", name: "Web", done: true, readAt: NOW, prs: freshProjectPrs() };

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

const details = (): string[] => azureTicketGaps(db).map((g) => g.detail);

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
    expect(azureTicketGaps(db, { mine: true }).map((g) => g.detail)).toEqual([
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
      "Azure DevOps: the last sync failed, so its newest tickets may be missing here.",
    ]);
  });

  test("a first run that could not even list the projects", () => {
    connected({ projects: [] });
    expect(details()).toEqual([
      "Azure DevOps: it is not known which projects were read, so tickets may be missing here.",
    ]);
  });

  test("a first round that is still going on names what is not read yet", () => {
    connected({ projects: [PAY, { id: "p2", name: "Web", done: false, prs: freshProjectPrs() }] });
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
