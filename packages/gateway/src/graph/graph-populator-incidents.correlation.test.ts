import type { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { upsertIndexedItem } from "../index/item-store.ts";
import { correlations, freshDb, HOUR } from "./testing/graph-populator-incidents.test-helpers.ts";

function seedDeploy(db: Database, at: number, service: string): void {
  upsertIndexedItem(db, {
    service: "github",
    type: "deployment",
    externalId: "deploy-9",
    title: "Deploy checkout v2",
    bodyPreview: "",
    modifiedAt: at,
    syncedAt: at,
    metadata: { service },
  });
}

function seedIncident(db: Database, at: number, service: string): void {
  upsertIndexedItem(db, {
    service: "pagerduty",
    type: "incident",
    externalId: "PD-1",
    title: "Checkout 500s",
    bodyPreview: "",
    modifiedAt: at,
    syncedAt: at,
    metadata: { service },
  });
}

test("an incident shortly after a deploy of the same service correlates", () => {
  const db = freshDb();
  const t = Date.now();
  seedDeploy(db, t, "checkout");
  seedIncident(db, t + HOUR, "checkout");

  expect(correlations(db)).toEqual([
    { from: "deployment:github:deploy-9", to: "incident:pagerduty:PD-1" },
  ]);
});

test("correlation is emitted regardless of which side syncs last", () => {
  const db = freshDb();
  const t = Date.now();
  seedIncident(db, t + HOUR, "checkout");
  seedDeploy(db, t, "checkout");

  expect(correlations(db)).toEqual([
    { from: "deployment:github:deploy-9", to: "incident:pagerduty:PD-1" },
  ]);
});

test("an incident outside the window does not correlate", () => {
  const db = freshDb();
  const t = Date.now();
  seedDeploy(db, t, "checkout");
  seedIncident(db, t + 5 * HOUR, "checkout");

  expect(correlations(db)).toEqual([]);
});

test("an incident before the deploy does not correlate", () => {
  const db = freshDb();
  const t = Date.now();
  seedDeploy(db, t, "checkout");
  seedIncident(db, t - HOUR, "checkout");

  expect(correlations(db)).toEqual([]);
});

test("a different service does not correlate", () => {
  const db = freshDb();
  const t = Date.now();
  seedDeploy(db, t, "checkout");
  seedIncident(db, t + HOUR, "search");

  expect(correlations(db)).toEqual([]);
});

test("re-syncing an incident to a different service retires the stale correlation", () => {
  const db = freshDb();
  const t = Date.now();
  seedDeploy(db, t, "checkout");
  seedIncident(db, t + HOUR, "checkout");
  expect(correlations(db)).toHaveLength(1);

  // The incident is re-classified against a different service.
  seedIncident(db, t + HOUR, "search");

  expect(correlations(db)).toEqual([]);
});

test("re-syncing an incident out of the window retires the stale correlation", () => {
  const db = freshDb();
  const t = Date.now();
  seedDeploy(db, t, "checkout");
  seedIncident(db, t + HOUR, "checkout");
  expect(correlations(db)).toHaveLength(1);

  // The incident's true start time turns out to be much later.
  seedIncident(db, t + 5 * HOUR, "checkout");

  expect(correlations(db)).toEqual([]);
});

test("re-syncing a deployment without a service retires the correlation it emitted", () => {
  const db = freshDb();
  const t = Date.now();
  seedDeploy(db, t, "checkout");
  seedIncident(db, t + HOUR, "checkout");
  expect(correlations(db)).toHaveLength(1);

  // The deployment's service classification is retracted.
  upsertIndexedItem(db, {
    service: "github",
    type: "deployment",
    externalId: "deploy-9",
    title: "Deploy checkout v2",
    bodyPreview: "",
    modifiedAt: t,
    syncedAt: t,
    metadata: {},
  });

  expect(correlations(db)).toEqual([]);
});

test("re-syncing an incident without a service retires the correlation pointing at it", () => {
  const db = freshDb();
  const t = Date.now();
  seedDeploy(db, t, "checkout");
  seedIncident(db, t + HOUR, "checkout");
  expect(correlations(db)).toHaveLength(1);

  // The incident's service classification is retracted.
  upsertIndexedItem(db, {
    service: "pagerduty",
    type: "incident",
    externalId: "PD-1",
    title: "Checkout 500s",
    bodyPreview: "",
    modifiedAt: t + HOUR,
    syncedAt: t + HOUR,
    metadata: {},
  });

  expect(correlations(db)).toEqual([]);
});

test("re-syncing a deployment far outside the window retires the correlation it emitted", () => {
  const db = freshDb();
  const t = Date.now();
  seedDeploy(db, t, "checkout");
  seedIncident(db, t + HOUR, "checkout");
  expect(correlations(db)).toHaveLength(1);

  // The deployment's true time turns out to be much earlier, well outside
  // the incident's backward-looking window.
  seedDeploy(db, t - 10 * HOUR, "checkout");

  expect(correlations(db)).toEqual([]);
});

test("a deployment fans out to every incident of the same service in its window", () => {
  const db = freshDb();
  const t = Date.now();
  seedDeploy(db, t, "checkout");

  upsertIndexedItem(db, {
    service: "pagerduty",
    type: "incident",
    externalId: "PD-1",
    title: "Checkout 500s",
    bodyPreview: "",
    modifiedAt: t + 30 * 60 * 1000,
    syncedAt: t + 30 * 60 * 1000,
    metadata: { service: "checkout" },
  });
  upsertIndexedItem(db, {
    service: "pagerduty",
    type: "incident",
    externalId: "PD-2",
    title: "Checkout 500s again",
    bodyPreview: "",
    modifiedAt: t + 90 * 60 * 1000,
    syncedAt: t + 90 * 60 * 1000,
    metadata: { service: "checkout" },
  });

  expect(correlations(db)).toEqual([
    { from: "deployment:github:deploy-9", to: "incident:pagerduty:PD-1" },
    { from: "deployment:github:deploy-9", to: "incident:pagerduty:PD-2" },
  ]);
});

test("an incident fans in from every deployment of the same service in its window", () => {
  const db = freshDb();
  const t = Date.now();

  upsertIndexedItem(db, {
    service: "github",
    type: "deployment",
    externalId: "deploy-1",
    title: "Deploy checkout v1",
    bodyPreview: "",
    modifiedAt: t,
    syncedAt: t,
    metadata: { service: "checkout" },
  });
  upsertIndexedItem(db, {
    service: "github",
    type: "deployment",
    externalId: "deploy-2",
    title: "Deploy checkout v2",
    bodyPreview: "",
    modifiedAt: t + 30 * 60 * 1000,
    syncedAt: t + 30 * 60 * 1000,
    metadata: { service: "checkout" },
  });

  seedIncident(db, t + HOUR, "checkout");

  expect(correlations(db)).toEqual([
    { from: "deployment:github:deploy-1", to: "incident:pagerduty:PD-1" },
    { from: "deployment:github:deploy-2", to: "incident:pagerduty:PD-1" },
  ]);
});

test("an incident with more than 20 deployments in its window correlates with all of them, nearest included", () => {
  const db = freshDb();
  const t = Date.now();

  // 25 deployments of the same service, spread across the two hours before
  // the incident. d24 is nearest (4 minutes before); d00 is farthest (100
  // minutes before) but still inside the window. There is no row cap: the
  // 2-hour window is the only bound, so every one of the 25 must correlate.
  for (let i = 0; i < 25; i++) {
    const minutesBefore = 4 + 4 * (24 - i);
    const at = t - minutesBefore * 60 * 1000;
    upsertIndexedItem(db, {
      service: "github",
      type: "deployment",
      externalId: `d${String(i).padStart(2, "0")}`,
      title: `Deploy ${i}`,
      bodyPreview: "",
      modifiedAt: at,
      syncedAt: at,
      metadata: { service: "checkout" },
    });
  }

  seedIncident(db, t, "checkout");

  const rels = correlations(db);
  expect(rels).toHaveLength(25);
  // The nearest deploy (most plausibly causal) and the farthest-but-still-
  // in-window deploy are both present — nothing is truncated.
  expect(rels.map((r) => r.from)).toContain("deployment:github:d24");
  expect(rels.map((r) => r.from)).toContain("deployment:github:d00");
});

test("re-syncing the deployment after 30 incidents in its window preserves every correlation", () => {
  const db = freshDb();
  const t = Date.now();
  seedDeploy(db, t, "checkout");

  for (let i = 0; i < 30; i++) {
    const at = t + (i + 1) * 60 * 1000;
    upsertIndexedItem(db, {
      service: "pagerduty",
      type: "incident",
      externalId: `PD-${i}`,
      title: `Checkout 500s ${i}`,
      bodyPreview: "",
      modifiedAt: at,
      syncedAt: at,
      metadata: { service: "checkout" },
    });
  }

  expect(correlations(db)).toHaveLength(30);

  // Re-syncing the deployment clears its ENTIRE outgoing direction (every
  // `correlates_with` edge from this deployment) and re-emits from scratch.
  // A cap on the re-emit side would destroy the surplus edges the incident
  // side legitimately created.
  seedDeploy(db, t, "checkout");

  expect(correlations(db)).toHaveLength(30);
});

test("re-syncing the incident after 30 deployments in its window preserves every correlation", () => {
  const db = freshDb();
  const t = Date.now();

  for (let i = 0; i < 30; i++) {
    const at = t - (i + 1) * 60 * 1000;
    upsertIndexedItem(db, {
      service: "github",
      type: "deployment",
      externalId: `deploy-${i}`,
      title: `Deploy checkout v${i}`,
      bodyPreview: "",
      modifiedAt: at,
      syncedAt: at,
      metadata: { service: "checkout" },
    });
  }

  seedIncident(db, t, "checkout");
  expect(correlations(db)).toHaveLength(30);

  // Re-syncing the incident clears its ENTIRE incoming direction (every
  // `correlates_with` edge into this incident) and re-emits from scratch.
  // A cap on the re-emit side would destroy the surplus edges the
  // deployment side legitimately created.
  seedIncident(db, t, "checkout");

  expect(correlations(db)).toHaveLength(30);
});
