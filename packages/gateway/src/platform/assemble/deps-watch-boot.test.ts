import type { Database } from "bun:sqlite";
import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  bump,
  DAY,
  freshDb,
  incident,
  NOW,
  pr,
  service,
} from "../../agents/_lib/__fixtures__/deps-seed.ts";
import {
  depsWatchMarkersEmpty,
  listAlertedOpenDepsPrs,
} from "../../agents/_lib/deps-watch-store.ts";
import { initLayeredConfig, resetLayeredConfigsForTests } from "../../config/layered-config.ts";
import { createSchedulerDepsWatchRefresher, runDepsWatchFromConfig } from "./deps-watch-boot.ts";

const dirs: string[] = [];
afterEach(() => {
  resetLayeredConfigsForTests();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function configDir(toml?: string): string {
  const d = mkdtempSync(join(tmpdir(), "nimbus-deps-watch-boot-"));
  dirs.push(d);
  if (toml !== undefined) {
    writeFileSync(join(d, "nimbus.toml"), toml);
    resetLayeredConfigsForTests();
    initLayeredConfig(d);
  }
  return d;
}

/** One open major lodash bump scoring 0.75 (see deps-watch.test.ts). */
function seedRisky(): Database {
  const db = freshDb();
  service(db, "pay", ["github:acme/pay"]);
  pr(db, {
    id: "past",
    number: 7,
    state: "merged",
    mergedAt: NOW - 30 * DAY,
    bumps: [bump({ from: "4.17.19", to: "4.17.20" })],
  });
  incident(db, "pay", NOW - 29 * DAY);
  pr(db, { id: "open", number: 42, bumps: [bump({ from: "4.17.21", to: "5.0.0" })] });
  return db;
}

const signal = (): AbortSignal => new AbortController().signal;
const tick = (ms: number) => new Promise((r) => setTimeout(r, ms));
/** Poll until `done()` (a slow CI runner may take far longer than the debounce), up to 10 s. */
async function waitFor(done: () => boolean): Promise<void> {
  for (const end = Date.now() + 10_000; !done() && Date.now() < end; ) await tick(10);
}

describe("runDepsWatchFromConfig: [deps] watch_threshold is read per pass (W5)", () => {
  test("no config: the default threshold 0.6 alerts at 0.75", async () => {
    const db = seedRisky();
    expect((await runDepsWatchFromConfig(db, configDir(), signal(), NOW)).alerted).toBe(1);
  });

  test("a configured threshold above the score does not alert", async () => {
    const db = seedRisky();
    const dir = configDir("[deps]\nwatch_threshold = 0.9\n");
    expect((await runDepsWatchFromConfig(db, dir, signal(), NOW)).alerted).toBe(0);
  });

  test("an out-of-range threshold falls back to the default", async () => {
    const db = seedRisky();
    const dir = configDir("[deps]\nwatch_threshold = 7\n");
    expect((await runDepsWatchFromConfig(db, dir, signal())).alerted).toBe(1);
  });
});

describe("createSchedulerDepsWatchRefresher (W8)", () => {
  test("a github sync runs the pass; another service does not", async () => {
    const db = seedRisky();
    const r = createSchedulerDepsWatchRefresher(
      { configDir: configDir() },
      db,
      { warn: () => {} },
      5,
    );
    r.onSync("gitlab");
    await tick(30);
    expect(depsWatchMarkersEmpty(db)).toBe(true);
    r.onSync("github");
    await waitFor(() => !depsWatchMarkersEmpty(db));
    r.stop();
    expect(listAlertedOpenDepsPrs(db, null)).toHaveLength(1);
  });

  test("a demo gateway never runs the pass", async () => {
    const db = seedRisky();
    const r = createSchedulerDepsWatchRefresher(
      { configDir: configDir(), demo: true },
      db,
      { warn: () => {} },
      5,
    );
    r.onSync("github");
    await tick(30);
    r.stop();
    expect(depsWatchMarkersEmpty(db)).toBe(true);
  });

  test("a failed pass is logged, never thrown", async () => {
    const db = seedRisky();
    db.close();
    const warned: string[] = [];
    const r = createSchedulerDepsWatchRefresher(
      { configDir: configDir() },
      db,
      { warn: (_o: unknown, msg?: string) => void warned.push(msg ?? "") },
      5,
    );
    r.onSync("github");
    await waitFor(() => warned.length > 0);
    r.stop();
    expect(warned).toEqual(["deps-watch pass failed"]);
  });

  test("the default debounce builds; a stopped refresher never runs its pending pass", async () => {
    const db = seedRisky();
    const r = createSchedulerDepsWatchRefresher({ configDir: configDir() }, db, {
      warn: () => {},
    });
    expect(() => r.onSync("github")).not.toThrow();
    r.stop();
    await tick(20);
    expect(depsWatchMarkersEmpty(db)).toBe(true);
  });
});
