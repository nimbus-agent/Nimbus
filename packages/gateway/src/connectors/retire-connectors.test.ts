import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { createRpcFixture, type RpcFixture } from "../../test/helpers/rpc-harness.ts";
import { upsertIndexedItem } from "../index/item-store.ts";
import { loadSchedulerState } from "../sync/scheduler-store.ts";
import type { NimbusVault } from "../vault/nimbus-vault.ts";
import { getConnectorHealth, getConnectorHealthHistory, transitionHealth } from "./health.ts";
import { resumeRemovalsAndRetire, retireConnectors } from "./retire-connectors.ts";
import { RETIRED_CONNECTOR_REASON } from "./retired-connectors.ts";

const REASON = RETIRED_CONNECTOR_REASON.google_photos;
let fixture: RpcFixture;

beforeEach(() => {
  fixture = createRpcFixture();
  fixture.localIndex.ensureConnectorSchedulerRegistration("google_photos", 60_000, 1_000);
  // What a start before this release leaves: a row the scheduler found not configured.
  transitionHealth(fixture.localIndex.getDatabase(), "google_photos", { type: "not_configured" });
});

afterEach(() => {
  fixture.cleanup();
});

const db = () => fixture.localIndex.getDatabase();
const rows = () => ({
  scheduler: loadSchedulerState(db(), "google_photos"),
  health: db().query("SELECT 1 FROM sync_state WHERE connector_id = 'google_photos'").get(),
});

function addPhoto(): void {
  upsertIndexedItem(db(), {
    service: "google_photos",
    type: "photo",
    externalId: "p1",
    title: "beach.jpg",
    modifiedAt: 1_000,
    syncedAt: 1_000,
  });
}

function expectPaused(): void {
  expect(rows().scheduler?.paused).toBe(1);
  const health = getConnectorHealth(db(), "google_photos");
  expect(health.state).toBe("paused");
  expect(health.lastError).toBe(REASON);
}

describe("retireConnectors", () => {
  test("an install that never used it loses the two bookkeeping rows", async () => {
    await retireConnectors(fixture.vault, db());
    expect(rows().scheduler).toBeNull();
    expect(rows().health).toBeNull();
  });

  test("indexed items alone keep the row, paused with the reason, and the items stay", async () => {
    addPhoto();
    await retireConnectors(fixture.vault, db());
    expectPaused();
    expect(db().query("SELECT 1 FROM item WHERE service = 'google_photos'").all()).toHaveLength(1);
    expect(fixture.localIndex.persistedConnectorStatuses("google_photos")[0]?.lastError).toBe(
      REASON,
    );
  });

  test("a stored key alone keeps the row, paused", async () => {
    await fixture.vault.set("google_photos.oauth", "x");
    await retireConnectors(fixture.vault, db());
    expectPaused();
    expect(await fixture.vault.get("google_photos.oauth")).toBe("x");
  });

  test.each<[string, Partial<NimbusVault>]>([
    ["the keychain is locked", { probeReadable: async () => "locked" }],
    ["the lookup failed", { holdsNothing: async () => false }],
    [
      "the read throws",
      {
        get: async () => {
          throw new Error("vault locked");
        },
      },
    ],
  ])("a Vault that cannot say the key is absent counts it as present: %s", async (_what, over) => {
    await retireConnectors({ ...fixture.vault, ...over }, db());
    expectPaused();
  });

  test("a start that stopped before the row read as configured is finished by the next one", async () => {
    addPhoto();
    await retireConnectors(fixture.vault, db());
    db().run("UPDATE sync_state SET configured = 0 WHERE connector_id = 'google_photos'");
    await retireConnectors(fixture.vault, db());
    expectPaused();
  });

  test("a probe that says absent is believed, ahead of get()", async () => {
    await retireConnectors(
      {
        ...fixture.vault,
        probeReadable: async () => "absent",
        get: async () => "never read",
      },
      db(),
    );
    expect(rows().scheduler).toBeNull();
  });

  test("a second start adds no health history", async () => {
    addPhoto();
    await retireConnectors(fixture.vault, db());
    const before = getConnectorHealthHistory(db(), "google_photos").length;
    await retireConnectors(fixture.vault, db());
    expect(getConnectorHealthHistory(db(), "google_photos")).toHaveLength(before);
  });

  test("a row paused by the owner gets the reason", async () => {
    addPhoto();
    fixture.localIndex.pauseConnectorSync("google_photos");
    await retireConnectors(fixture.vault, db());
    expectPaused();
  });

  test("no row: nothing is created", async () => {
    await retireConnectors(fixture.vault, db());
    await retireConnectors(fixture.vault, db());
    expect(rows().scheduler).toBeNull();
    expect(rows().health).toBeNull();
  });

  test("a failing database does not stop boot", async () => {
    db().run("DROP TABLE scheduler_state");
    await expect(retireConnectors(fixture.vault, db())).resolves.toBeUndefined();
  });

  test("boot runs the retirement after the pending removals", async () => {
    await resumeRemovalsAndRetire(fixture.vault, fixture.localIndex);
    expect(rows().scheduler).toBeNull();
  });
});
