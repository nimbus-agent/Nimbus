import type { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { createMemoryIndexDb } from "../../../connectors/connector-sync-test-helpers.ts";
import {
  configMap,
  HOUR,
  resolverFor,
  serviceConfig,
  T0,
  writeDeployment,
} from "../../../incident/__fixtures__/index-writers.ts";
import { selectDeploymentsBetween } from "../oncall-queries.ts";

const payments = serviceConfig();
const ledger = serviceConfig({ serviceId: "ledger", repos: [] });
const resolver = resolverFor(...configMap(payments, ledger).values());
const PAY = "payment-service";
const MIN = 60_000;

let db: Database;
beforeEach(() => {
  db = createMemoryIndexDb();
});
afterEach(() => db.close());

const deploy = (minutes: number, over: Parameters<typeof writeDeployment>[2] = {}): string =>
  writeDeployment(db, resolver, {
    startedAtMs: T0 + minutes * MIN,
    runId: `${over.service ?? PAY}-${String(minutes)}`,
    ...over,
  });
const between = (over: { fromMs?: number; beforeMs?: number; limit?: number } = {}) =>
  selectDeploymentsBetween(db, [PAY], ["prod"], {
    fromMs: T0,
    beforeMs: T0 + HOUR,
    limit: 5,
    ...over,
  });

describe("the deployments of a window", () => {
  test("newest first, at most the limit, and all of them counted", () => {
    const ids = [1, 2, 3, 4, 5, 6, 7].map((m) => deploy(m));
    const found = between();
    expect(found.rows.map((r) => r.id)).toEqual(ids.slice(2).reverse());
    expect(found.total).toBe(7);
  });

  test("the first moment is in the window, the last one is not", () => {
    const first = deploy(0);
    deploy(-1);
    deploy(60);
    expect(between()).toMatchObject({ rows: [{ id: first }], total: 1 });
  });

  test("two at the same time are in the order of their ids", () => {
    const ids = [deploy(5, { runId: "b" }), deploy(5, { runId: "a" })];
    expect(between().rows.map((r) => r.id)).toEqual(ids.reverse());
  });

  test("another environment and another service are not in it, a second service is when asked for", () => {
    const own = deploy(5);
    deploy(6, { environment: "staging" });
    const other = deploy(7, { service: "ledger" });
    expect(between().rows).toMatchObject([
      { id: own, serviceId: PAY, externalId: "github-actions:run-payment-service-5" },
    ]);
    const both = selectDeploymentsBetween(db, [PAY, "ledger"], ["prod"], {
      fromMs: T0,
      beforeMs: T0 + HOUR,
      limit: 5,
    });
    expect(both.rows.map((r) => [r.id, r.serviceId])).toEqual([
      [other, "ledger"],
      [own, PAY],
    ]);
  });

  test("without a service or an environment there is nothing to ask", () => {
    deploy(5);
    const window = { fromMs: T0, beforeMs: T0 + HOUR, limit: 5 };
    expect(selectDeploymentsBetween(db, [], ["prod"], window)).toEqual({ rows: [], total: 0 });
    expect(selectDeploymentsBetween(db, [PAY], [], window)).toEqual({ rows: [], total: 0 });
  });

  test("a deployment whose item is gone is listed under its id", () => {
    const id = deploy(5);
    db.run("PRAGMA foreign_keys = OFF");
    db.run("DELETE FROM item WHERE id = ?", [id]);
    expect(between().rows).toMatchObject([{ id, title: id, externalId: null }]);
  });
});
