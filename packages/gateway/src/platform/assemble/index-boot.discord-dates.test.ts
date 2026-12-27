/** Opening the index corrects Discord messages dated by their sync, and never fails on it. */
import { afterEach, beforeEach, expect, it } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { upsertIndexedItem } from "../../index/item-store.ts";
import { openGatewaySqlite } from "./index-boot.ts";

const SENT = Date.UTC(2025, 7, 30, 10, 28, 52);
const SYNCED = Date.UTC(2026, 11, 26, 14, 19, 3);

let root: string;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "nimbus-index-boot-dates-"));
});
afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

function open(errors: string[] = []) {
  const stops: Array<() => void> = [];
  const { db } = openGatewaySqlite(root, stops, {
    info: () => {},
    error: (m: unknown) => void errors.push(String(m)),
  });
  return {
    db,
    close: () => {
      for (const stop of stops) stop();
      db.close();
    },
  };
}

it.each([
  ["corrects a message dated by its sync", false, SENT],
  ["opens all the same when the correction fails, and says so", true, SYNCED],
])("%s", (_name, broken, expected) => {
  const first = open();
  upsertIndexedItem(first.db, {
    service: "discord",
    type: "message",
    externalId: `1:${String(BigInt(SENT - 1_420_070_400_000) << 22n)}`,
    title: "t",
    bodyPreview: "t",
    modifiedAt: SYNCED,
    metadata: {},
    syncedAt: SYNCED,
  });
  if (broken) {
    first.db.run(
      "CREATE TRIGGER refuse BEFORE UPDATE OF modified_at ON item BEGIN SELECT RAISE(ABORT, 'no'); END",
    );
  }
  first.close();
  const errors: string[] = [];
  const second = open(errors);
  const row = second.db.query("SELECT modified_at AS at FROM item").get();
  second.close();
  expect(row).toEqual({ at: expected });
  expect(errors).toHaveLength(broken ? 1 : 0);
});
