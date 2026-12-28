import type { Database } from "bun:sqlite";
import { afterEach, describe, expect, test } from "bun:test";
import { createMemoryIndexDb } from "../../connectors/connector-sync-test-helpers.ts";
import { dbRun } from "../../db/write.ts";
import { correlate, readDeployments, readDue } from "./deploys-and-due.ts";
import type { Tracked } from "./tracked-items.ts";
import type { HandoffDeployment, HandoffServiceBinding, HandoffWindow } from "./types.ts";

const NOW = 1_800_000_000_000;
const HOUR = 3_600_000;
const WINDOW: HandoffWindow = {
  fromMs: NOW - 8 * HOUR,
  toMs: NOW,
  basis: "default",
  reason: "test",
};

const dbs: Database[] = [];
afterEach(() => {
  for (const d of dbs.splice(0)) d.close();
});
function db(): Database {
  const d = createMemoryIndexDb();
  dbs.push(d);
  return d;
}

/** A deployment row and the item it annotates. */
function deployment(d: Database, id: string, serviceId: string, startedAtMs: number): void {
  dbRun(
    d,
    `INSERT INTO item (id, service, type, external_id, title, url, modified_at, author_id, metadata, synced_at)
     VALUES (?, 'github_actions', 'ci_run', ?, ?, NULL, ?, NULL, NULL, ?)`,
    [id, id, `Deploy ${id}`, startedAtMs, NOW],
  );
  dbRun(
    d,
    `INSERT INTO deployment_items
       (id, provider, nimbus_service_id, environment, sha, ref, started_at_ms, finished_at_ms,
        conclusion, workflow_url, ci_run_external_id, created_at)
     VALUES (?, 'github-actions', ?, 'prod', 'abc', 'refs/heads/main', ?, NULL, 'success', NULL, NULL, ?)`,
    [id, serviceId, startedAtMs, NOW],
  );
}

describe("readDeployments", () => {
  test("keeps the deployments in the window whose service is in scope", () => {
    const d = db();
    deployment(d, "dep-a", "checkout", NOW - HOUR);
    deployment(d, "dep-b", "search", NOW - HOUR);
    deployment(d, "dep-old", "checkout", NOW - 9 * HOUR);
    const scoped = readDeployments(d, WINDOW, {
      serviceIds: new Set(["checkout"]),
      pdIds: new Set(),
      tags: new Set(),
    });
    expect(scoped.anyIndexed).toBe(true);
    expect(scoped.all.map((x) => [x.id, x.title, x.url])).toEqual([
      ["dep-a", "Deploy dep-a", null],
    ]);
  });

  test("says when no deployment is indexed at all", () => {
    expect(readDeployments(db(), WINDOW, { serviceIds: null, pdIds: null, tags: null })).toEqual({
      all: [],
      anyIndexed: false,
    });
  });
});

const DEPLOY: HandoffDeployment = {
  id: "dep-a",
  title: "Deploy",
  url: null,
  serviceId: "checkout",
  environment: "prod",
  provider: "github-actions",
  conclusion: "success",
  startedAtMs: NOW - 2 * HOUR,
  sha: "abc",
};

const BINDING: HandoffServiceBinding = {
  serviceId: "checkout",
  pagerdutyServices: ["PSVC1"],
  jsmAlertTags: [" Checkout "],
  incidentWindowMinutes: 60,
};

function item(over: Partial<Tracked>): Tracked {
  return {
    source: "pagerduty",
    itemId: "i1",
    title: "Item",
    url: null,
    status: "triggered",
    severity: null,
    openedAtMs: DEPLOY.startedAtMs + 1,
    endedAtMs: null,
    ended: false,
    acknowledged: false,
    pagerdutyServiceId: "PSVC1",
    tags: [],
    ...over,
  };
}

describe("correlate", () => {
  const ids = (tracked: readonly Tracked[], configs = [BINDING]): string[] =>
    correlate([DEPLOY], tracked, configs, WINDOW, true).flatMap((c) =>
      c.items.map((i) => i.itemId),
    );

  test("matches what opened within the service's window after the deployment", () => {
    expect(
      ids([
        item({ itemId: "inside" }),
        item({ itemId: "at-start", openedAtMs: DEPLOY.startedAtMs }),
        item({ itemId: "at-end", openedAtMs: DEPLOY.startedAtMs + HOUR }),
        item({ itemId: "before", openedAtMs: DEPLOY.startedAtMs - 1 }),
        item({ itemId: "after", openedAtMs: DEPLOY.startedAtMs + HOUR + 1 }),
        item({ itemId: "undated", openedAtMs: null }),
      ]),
    ).toEqual(["inside", "at-start", "at-end"]);
  });

  test("an incident needs the service's PagerDuty id, an alert one of its tags in any case", () => {
    expect(
      ids([
        item({ itemId: "other-service", pagerdutyServiceId: "PSVC9" }),
        item({ itemId: "no-service", pagerdutyServiceId: null }),
        item({ itemId: "tagged", source: "jsm", tags: ["CHECKOUT"] }),
        item({ itemId: "untagged", source: "jsm", tags: ["search"] }),
      ]),
    ).toEqual(["tagged"]);
  });

  test("a deployment of an unconfigured service, or with nothing after it, is left out", () => {
    expect(correlate([DEPLOY], [item({})], [], WINDOW, true)).toEqual([]);
    expect(correlate([DEPLOY], [], [BINDING], WINDOW, true)).toEqual([]);
  });
});

describe("readDue", () => {
  const put = (d: Database, id: string, metadata: string | null): void => {
    dbRun(
      d,
      `INSERT INTO item (id, service, type, external_id, title, url, modified_at, author_id, metadata, synced_at)
       VALUES (?, 'github', 'issue', ?, ?, NULL, ?, NULL, ?, ?)`,
      [id, id, id, NOW, metadata, NOW],
    );
    dbRun(
      d,
      "INSERT INTO work_snapshot (service, relation, item_id, captured_at) VALUES ('github', 'assigned', ?, ?)",
      [id, NOW],
    );
  };

  test("counts every snapshot row but lists only items with a readable due date in reach", () => {
    const d = db();
    put(d, "b-due", JSON.stringify({ due_at_ms: NOW - HOUR }));
    put(d, "a-due", JSON.stringify({ due_at_ms: NOW - HOUR }));
    put(d, "far", JSON.stringify({ due_at_ms: NOW + 48 * HOUR }));
    put(d, "undated", JSON.stringify({ due_at_ms: "soon" }));
    put(d, "broken", "{");
    put(d, "none", null);
    const r = readDue(d, WINDOW, "UTC");
    expect(r.snapshotRows).toBe(6);
    expect(r.due.map((x) => [x.itemId, x.overdue])).toEqual([
      ["a-due", true],
      ["b-due", true],
    ]);
  });
});
