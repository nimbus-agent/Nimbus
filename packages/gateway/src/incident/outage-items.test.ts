import type { Database } from "bun:sqlite";
import { afterEach, describe, expect, test } from "bun:test";

import { createMemoryIndexDb } from "../connectors/connector-sync-test-helpers.ts";
import { optimizeQueryPlanner } from "../db/writable-pragmas.ts";
import { resolverFor, serviceConfig, T0 } from "./__fixtures__/index-writers.ts";
import {
  writePagerdutyIncident,
  writePrometheusAlert,
  writeSentryIssue,
} from "./__fixtures__/trigger-writers.ts";
import { outageItemsSince } from "./outage-items.ts";

const MIN = 60_000;
const resolver = resolverFor(serviceConfig());
const dbs: Database[] = [];
afterEach(() => {
  for (const d of dbs.splice(0)) d.close();
});
function db(): Database {
  const d = createMemoryIndexDb();
  dbs.push(d);
  return d;
}

describe("which pages and alerts", () => {
  test("those that began in the window, however late they ended, the earliest first, then by id", () => {
    const d = db();
    const page = (id: string, minute: number, resolvedAtMs?: number): string =>
      writePagerdutyIncident(
        d,
        {
          id,
          openedAtMs: T0 + minute * MIN,
          ...(resolvedAtMs === undefined ? {} : { status: "resolved", resolvedAtMs }),
        },
        resolver,
      );
    page("BEFORE", -1);
    const z = page("Z", 10);
    const a = page("A", 10);
    const long = page("LONG", 5, T0 + 500 * MIN);
    const alert = writePrometheusAlert(d, { id: "x", openedAtMs: T0 + 30 * MIN }, resolver);
    const after = page("AFTER", 31);
    const ids = (toMs?: number): string[] =>
      outageItemsSince(d, resolver, T0, toMs).map((x) => x.itemId);
    expect(ids(T0 + 30 * MIN)).toEqual([long, a, z, alert]);
    expect(ids()).toEqual([long, a, z, alert, after]);
  });

  test("a row whose metadata is not readable is left out, not an error", () => {
    const d = db();
    const p = writePagerdutyIncident(d, { id: "P", openedAtMs: T0 }, resolver);
    d.run("UPDATE item SET metadata = '{' WHERE id = ?", [p]);
    expect(outageItemsSince(d, resolver, T0, T0 + MIN)).toEqual([]);
  });
});

test("the index of service, type and time is used, also once SQLite has statistics", () => {
  const d = db();
  for (let i = 0; i < 300; i += 1) {
    const openedAtMs = T0 + i * MIN;
    writePagerdutyIncident(d, { id: `P${String(i)}`, openedAtMs }, resolver);
    writeSentryIssue(d, { id: `S${String(i)}`, level: "error", firstSeenMs: openedAtMs }, resolver);
  }
  // What the gateway does at every start (`optimizeQueryPlanner`).
  optimizeQueryPlanner(d);
  let sql = "";
  let given: (string | number)[] = [];
  const spy = {
    query: (text: string) => ({
      all: (...params: (string | number)[]) => {
        sql = text;
        given = params;
        return [];
      },
    }),
  } as unknown as Database;
  for (const toMs of [undefined, T0 + 290 * MIN]) {
    outageItemsSince(spy, resolver, T0 + 280 * MIN, toMs);
    const plan = d.query(`EXPLAIN QUERY PLAN ${sql}`).all(...given) as { detail: string }[];
    const text = plan.map((r) => r.detail).join("\n");
    expect(text).toContain("idx_item_service_type_modified");
    expect(text).not.toContain("SCAN item");
  }
});
