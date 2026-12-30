import type { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { createMemoryIndexDb } from "../connectors/connector-sync-test-helpers.ts";
import { selectAlertEpisodes } from "./alert-episode-store.ts";
import { upsertIndexedItem } from "./item-store.ts";

const META = {
  status: "open",
  severity: "critical",
  alert_name: "HighErrorRate",
  alert_service: "checkout",
  environment: "production",
  opened_at_ms: 1000,
  opened_exact: false,
  last_seen_ms: 5000,
  instances: 4,
  muted: "yes",
  key_hash: "abc",
  baseline: true,
};

function put(
  db: Database,
  externalId: string,
  metadata: Record<string, unknown>,
  over: { service?: string; type?: string } = {},
): void {
  upsertIndexedItem(db, {
    service: over.service ?? "prometheus",
    type: over.type ?? "alert",
    externalId,
    title: "HighErrorRate on checkout",
    bodyPreview: "Too many errors",
    url: null,
    canonicalUrl: null,
    modifiedAt: 1000,
    authorId: null,
    metadata,
    syncedAt: 6000,
  });
}

test("an episode comes back as it was stored", () => {
  const db = createMemoryIndexDb();
  put(db, "abc:1000", META);
  expect(selectAlertEpisodes(db, "prometheus", 0)).toEqual([
    {
      externalId: "abc:1000",
      keyHash: "abc",
      key: {
        name: "HighErrorRate",
        service: "checkout",
        environment: "production",
        severity: "critical",
      },
      status: "open",
      openedAtMs: 1000,
      openedExact: false,
      lastSeenAtMs: 5000,
      closedAtMs: null,
      reopenedAtMs: null,
      instances: 4,
      baseline: true,
      muted: "yes",
      preview: "Too many errors",
    },
  ]);
});

test("open episodes always, closed ones only when seen after the given time", () => {
  const db = createMemoryIndexDb();
  put(db, "abc:1", META);
  put(db, "abc:2", { ...META, status: "closed", closed_at_ms: 5000, reopened_at_ms: 3000 });
  put(db, "abc:3", { ...META, status: "closed", closed_at_ms: 9000, last_seen_ms: 9000 });
  const ids = (since: number): string[] =>
    selectAlertEpisodes(db, "prometheus", since)
      .map((e) => e.externalId)
      .sort();
  expect(ids(5000)).toEqual(["abc:1", "abc:3"]);
  expect(ids(4999)).toEqual(["abc:1", "abc:2", "abc:3"]);
  const reopened = selectAlertEpisodes(db, "prometheus", 0).find((e) => e.externalId === "abc:2");
  expect([reopened?.closedAtMs, reopened?.reopenedAtMs]).toEqual([5000, 3000]);
});

test("another service's alerts and other item types are not returned", () => {
  const db = createMemoryIndexDb();
  put(db, "abc:1", META, { service: "jira" });
  put(db, "abc:2", META, { type: "incident" });
  expect(selectAlertEpisodes(db, "prometheus", 0)).toEqual([]);
});

test("a row that cannot be read as an episode is left out", () => {
  const db = createMemoryIndexDb();
  put(db, "broken", META);
  db.run("UPDATE item SET metadata = '{bad'");
  put(db, "no-name", { ...META, alert_name: 5 });
  put(db, "no-hash", { ...META, key_hash: undefined });
  put(db, "no-start", { ...META, opened_at_ms: "soon" });
  put(db, "no-end", { ...META, last_seen_ms: null });
  put(db, "poor", { ...META, muted: 7, instances: "many", severity: null, baseline: "yes" });
  const [poor, ...rest] = selectAlertEpisodes(db, "prometheus", 0);
  expect(rest).toEqual([]);
  expect(poor).toMatchObject({
    externalId: "poor",
    muted: "unknown",
    instances: 1,
    baseline: false,
    key: { severity: "" },
  });
});
