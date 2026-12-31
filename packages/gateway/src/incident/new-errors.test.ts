import type { Database } from "bun:sqlite";
import { afterEach, beforeEach, expect, test } from "bun:test";
import { createMemoryIndexDb } from "../connectors/connector-sync-test-helpers.ts";
import { T0 } from "./__fixtures__/index-writers.ts";
import { writeSentryIssue } from "./__fixtures__/trigger-writers.ts";
import { selectNewErrors } from "./new-errors.ts";

let db: Database;
beforeEach(() => {
  db = createMemoryIndexDb();
});
afterEach(() => db.close());

const select = (over: Partial<Parameters<typeof selectNewErrors>[1]> = {}) =>
  selectNewErrors(db, {
    projects: ["payments-api"],
    fromMs: T0,
    untilMs: T0 + 100,
    beforeMs: null,
    excludeItemId: "",
    limit: 3,
    ...over,
  });
const write = (at: number, project?: string): string =>
  writeSentryIssue(db, {
    id: `${project ?? ""}${String(at)}`,
    title: `Error at ${String(at)}`,
    firstSeenMs: T0 + at,
    lastSeenMs: T0 + 9_000,
    ...(project === undefined ? {} : { project }),
  });

test("first seen from the start to the alert, both included, the earliest first", () => {
  const ids = [0, 100, 50].map((at) => write(at));
  write(-1);
  write(101);
  expect(select().items.map((e) => e.id)).toEqual([ids[0], ids[2], ids[1]] as string[]);
  expect(select().items[0]).toEqual({
    id: "sentry:0",
    title: "Error at 0",
    url: null,
    firstSeenMs: T0,
  });
});

test("the next deployment's first moment belongs to that one", () => {
  const id = write(49);
  write(50);
  expect(select({ beforeMs: T0 + 50 })).toMatchObject({ total: 1, items: [{ id }] });
});

test("another project's errors are not counted, and without a project there are none", () => {
  write(5, "search-api");
  expect(select().total).toBe(0);
  expect(select({ projects: [] })).toEqual({ total: 0, items: [] });
  expect(select({ projects: ["search-api", "payments-api"] }).total).toBe(1);
});
