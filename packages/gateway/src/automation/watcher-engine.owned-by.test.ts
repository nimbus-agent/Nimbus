/** A watcher for one person's incidents, on the rows and relations a real sync writes. */
import type { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { upsertIndexedItemForSync } from "../index/item-store.ts";
import { mergePeople, resolvePersonForSync } from "../people/linker.ts";
import { makeDb } from "./testing/watcher-engine.test-helpers.ts";
import { evaluateWatchersAfterSync } from "./watcher-engine.ts";
import { insertWatcher } from "./watcher-store.ts";

const T0 = 1_700_000_000_000;

/** An incident as the PagerDuty sync stores it. */
function syncIncident(db: Database, title: string, assignees: string[], at = T0 + 1000): void {
  upsertIndexedItemForSync(
    { db, depth: "full" },
    {
      service: "pagerduty",
      type: "incident",
      externalId: `Q-${title}`,
      title,
      modifiedAt: at,
      syncedAt: at,
      metadata: { status: "triggered", assignee_emails: assignees },
    },
  );
}

function personId(db: Database, hints: { canonicalEmail?: string; githubLogin?: string }): string {
  const id = resolvePersonForSync(db, hints);
  if (id === null) throw new Error("no person");
  return id;
}

const dana = (db: Database): string => personId(db, { canonicalEmail: "dana@example.com" });

function watchIncidentsOf(db: Database, externalId: string): void {
  insertWatcher(db, {
    name: "mine",
    enabled: 1,
    condition_type: "incident_opened",
    condition_json: JSON.stringify({ filter: {} }),
    action_type: "notify",
    action_json: "{}",
    created_at: T0,
    graph_predicate_json: JSON.stringify({
      relation: "owned_by",
      target: { type: "person", externalId },
    }),
  });
}

/** What the watchers say after a PagerDuty sync, with how many items each fired for. */
function evaluate(db: Database, nowMs: number, graphConditionsEnabled = true): string[] {
  const said: string[] = [];
  let body = "";
  evaluateWatchersAfterSync(
    db,
    "pagerduty",
    nowMs,
    (_title, text) => {
      body = text;
    },
    {
      graphConditionsEnabled,
      onNotice: ({ matchCount, capped }) =>
        said.push(`${body} (${String(matchCount)}${capped ? " or more" : ""})`),
    },
  );
  return said;
}

describe("a watcher for one person's incidents", () => {
  test("fires for the incident assigned to them, and for no other", () => {
    const db = makeDb();
    watchIncidentsOf(db, dana(db));

    syncIncident(db, "nobody's", []);
    syncIncident(db, "lee's", ["lee@example.com"]);
    expect(evaluate(db, T0 + 2000)).toEqual([]);

    syncIncident(db, "dana's", ["lee@example.com", "dana@example.com"], T0 + 3000);
    syncIncident(db, "another of lee's", ["lee@example.com"], T0 + 3000);
    expect(evaluate(db, T0 + 4000)).toEqual(["mine: pagerduty: dana's (1)"]);
  });

  test("finds theirs behind any number of newer ones, and says at most five", () => {
    const db = makeDb();
    watchIncidentsOf(db, dana(db));
    syncIncident(db, "dana's", ["dana@example.com"]);
    for (let i = 0; i < 8; i += 1) syncIncident(db, `lee's ${String(i)}`, ["lee@example.com"]);
    expect(evaluate(db, T0 + 2000)).toEqual(["mine: pagerduty: dana's (1)"]);

    for (let i = 0; i < 8; i += 1) syncIncident(db, `burst ${String(i)}`, ["dana@example.com"]);
    expect(evaluate(db, T0 + 3000)).toEqual(["mine: pagerduty: burst 7 (5 or more)"]);
  });

  test("fires once an open incident is given to them", () => {
    const db = makeDb();
    watchIncidentsOf(db, dana(db));
    syncIncident(db, "handed over", ["lee@example.com"]);
    expect(evaluate(db, T0 + 2000)).toEqual([]);
    syncIncident(db, "handed over", ["dana@example.com"], T0 + 3000);
    expect(evaluate(db, T0 + 4000)).toEqual(["mine: pagerduty: handed over (1)"]);
  });

  test("keeps firing when the person it names turned out to be another one", () => {
    const db = makeDb();
    const account = personId(db, { githubLogin: "dana" });
    watchIncidentsOf(db, account);
    mergePeople(db, dana(db), account);
    syncIncident(db, "dana's", ["dana@example.com"]);
    expect(evaluate(db, T0 + 2000)).toEqual(["mine: pagerduty: dana's (1)"]);
  });

  test("fires for everybody's when graph conditions are switched off", () => {
    const db = makeDb();
    watchIncidentsOf(db, dana(db));
    syncIncident(db, "lee's", ["lee@example.com"]);
    expect(evaluate(db, T0 + 2000, false)).toEqual(["mine: pagerduty: lee's (1)"]);
  });
});
