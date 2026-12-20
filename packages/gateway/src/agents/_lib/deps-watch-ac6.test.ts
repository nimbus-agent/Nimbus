// Acceptance AC6 (Phase 12 slice 8, W4), the gateway half: a seeded open bump of a package whose past merged bump was
// followed by an incident on the owning service is alerted by the deps-watch pass, which writes no egress row and
// makes no network call (it has no executor and no upstream reader; D53's deps-watch clause makes that static). The
// briefing label of AC6 is the briefing section's test.
import type { Database } from "bun:sqlite";
import { afterEach, describe, expect, test } from "bun:test";

import { itemPrimaryKey } from "../../index/item-store.ts";
import { bump, DAY, freshDb, incident, NOW, pr, service } from "./__fixtures__/deps-seed.ts";
import { runDepsWatchPass } from "./deps-watch.ts";
import { listAlertedOpenDepsPrs } from "./deps-watch-store.ts";

const egressRows = (db: Database): number =>
  (db.query("SELECT COUNT(*) AS n FROM egress_ledger").get() as { n: number }).n;

const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
});

describe("AC6: deps-watch alerts on a risky bump from the index alone", () => {
  test("alerted, with the incident factor, and no egress row or network call", async () => {
    const db = freshDb();
    service(db, "pay", ["github:acme/pay"]);
    pr(db, {
      id: "past",
      number: 7,
      state: "merged",
      mergedAt: NOW - 30 * DAY,
      title: "Bump lodash from 4.17.19 to 4.17.20",
      bumps: [bump({ from: "4.17.19", to: "4.17.20" })],
    });
    incident(db, "pay", NOW - 29 * DAY);
    pr(db, {
      id: "open",
      number: 42,
      title: "Bump lodash from 4.17.21 to 5.0.0",
      bumps: [bump({ from: "4.17.21", to: "5.0.0" })],
    });
    let fetched = 0;
    globalThis.fetch = Object.assign(
      (): Promise<Response> => {
        fetched += 1;
        return Promise.reject(new Error("no network in deps-watch"));
      },
      { preconnect: realFetch.preconnect },
    );
    const before = egressRows(db);

    const counts = await runDepsWatchPass(db, {
      threshold: 0.6,
      projectRepos: {},
      nowMs: NOW,
    });

    expect(counts).toEqual({ evaluated: 1, alerted: 1, deferred: 0, firstRun: true });
    expect(fetched).toBe(0);
    expect(egressRows(db)).toBe(before);
    expect(egressRows(db)).toBe(0);
    const [alert] = listAlertedOpenDepsPrs(db, null);
    expect(alert?.itemId).toBe(itemPrimaryKey("github", "open"));
    expect(alert?.repo).toBe("acme/pay");
    expect(alert?.number).toBe(42);
    expect(alert?.score).toBeGreaterThanOrEqual(0.6);
    expect(alert?.summary?.packages).toEqual(["lodash"]);
    expect(alert?.summary?.factors.find((f) => f.id === "incidents")?.value).toBe(1);
    // The upstream factor is unknown (no reader is passed), so it is not among the stored known factors.
    expect(alert?.summary?.factors.some((f) => f.id === "upstream")).toBe(false);
  });
});
