import type { Database } from "bun:sqlite";
import { afterEach, beforeEach } from "bun:test";
import { createMemoryIndexDb } from "../../connectors/connector-sync-test-helpers.ts";
import type { PushDelivery } from "../push-runner.ts";
import { PushStore } from "../push-store.ts";

/** One test file's own state and hooks. Call it once, at the top of the file. */
export function setupPushSinksTests() {
  let db: Database;

  let store: PushStore;

  beforeEach(() => {
    db = createMemoryIndexDb();
    store = new PushStore(db);
  });

  afterEach(() => db.close());

  function item(id: string, status: "ok" | "failed", openedAtMs: number): PushDelivery {
    const row = store.insert(
      id,
      status === "ok"
        ? { status, sessionId: "s", briefMarkdown: "m", briefJson: "{}" }
        : { status, sessionId: null, failureCode: "timeout: x" },
      1,
    );
    return {
      row,
      incident: {
        id,
        title: `P1 ${id}`,
        url: null,
        status: "triggered",
        severity: "P1",
        urgency: "high",
        openedAtMs,
        pagerdutyServiceId: "S",
        assigneeEmails: [],
      },
    };
  }

  return {
    get store() {
      return store;
    },
    item,
  };
}
