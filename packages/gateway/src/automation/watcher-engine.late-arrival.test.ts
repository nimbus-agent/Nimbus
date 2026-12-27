import { expect, test } from "bun:test";
import { annotateDeployment } from "../deployment/annotate.ts";
import { upsertIndexedItem } from "../index/item-store.ts";
import { makeDb } from "./testing/watcher-engine.test-helpers.ts";
import { evaluateWatchersAfterSync } from "./watcher-engine.ts";
import { insertWatcher } from "./watcher-store.ts";

const T0 = 1_800_000_000_000;
const watcher = (condition_type: string) => ({
  name: "w",
  enabled: 1 as const,
  condition_type,
  condition_json: JSON.stringify({ filter: {} }),
  action_type: "notify" as const,
  action_json: "{}",
  created_at: T0,
});

test("an incident opened before another connector's sync, and synced after it, fires", () => {
  const db = makeDb();
  insertWatcher(db, watcher("incident_opened"));
  const fired: string[] = [];
  const notify = (_: string, b: string): void => void fired.push(b);
  // Opened at +10 s; GitHub syncs at +30 s; PagerDuty brings it at +60 s.
  evaluateWatchersAfterSync(db, "github", T0 + 30_000, notify);
  upsertIndexedItem(db, {
    service: "pagerduty",
    type: "incident",
    externalId: "P1",
    title: "down",
    modifiedAt: T0 + 10_000,
    syncedAt: T0 + 60_000,
    metadata: { status: "triggered" },
  });
  evaluateWatchersAfterSync(db, "pagerduty", T0 + 60_000, notify);
  expect(fired).toHaveLength(1);
});

test("a failed deployment reported when it ends fires", () => {
  const db = makeDb();
  insertWatcher(db, watcher("deploy_failed"));
  const fired: string[] = [];
  const notify = (_: string, b: string): void => void fired.push(b);
  evaluateWatchersAfterSync(db, "github", T0 + 120_000, notify);
  annotateDeployment(
    db,
    {
      service: "billing",
      provider: "github-actions",
      environment: "prod",
      sha: "abcdef1",
      ref: "main",
      status: "failure",
      started_at_ms: T0 + 60_000,
      finished_at_ms: T0 + 180_000,
      run_id: "1",
    },
    T0 + 181_000,
  );
  evaluateWatchersAfterSync(db, "github", T0 + 200_000, notify);
  expect(fired).toHaveLength(1);
});
