import { Database } from "bun:sqlite";
import { afterEach, beforeEach, expect, test } from "bun:test";

import { CURRENT_SCHEMA_VERSION } from "../index/local-index.ts";
import { runIndexedSchemaMigrations } from "../index/migrations/runner.ts";
import type { GuardContext } from "./guard-context.ts";
import { rebuildGuardFingerprints } from "./guard-rebuild.ts";
import { matchText } from "./match.ts";

const CTX: GuardContext = {
  salt: new Uint8Array(32).fill(7),
  own: { domains: new Set(["acme.io"]), addresses: new Set() },
};
const TICKET_RUN = "Please refund my order because the parcel vanished";
const COMMON_RUN = "thank you for contacting us we will reply";

let db: Database;

function addItem(id: string, service: string, body: string, metadata: object = {}): void {
  db.query(
    "INSERT INTO item (id, service, type, external_id, title, body, metadata, modified_at, synced_at) VALUES (?, ?, 'ticket', ?, 'Help', ?, ?, 1, 1)",
  ).run(id, service, id, body, JSON.stringify(metadata));
}

beforeEach(async () => {
  db = new Database(":memory:");
  runIndexedSchemaMigrations(db, CURRENT_SCHEMA_VERSION);
  addItem("zendesk:1", "zendesk", TICKET_RUN, {
    requester_email: "jane@cust.com",
    customer_name: "Jane Doe",
  });
  addItem("zendesk:2", "zendesk", COMMON_RUN);
  // The same phrase in an unmarked item makes it common.
  addItem("github:1", "github", COMMON_RUN);
  await rebuildGuardFingerprints(db, CTX, { liveContext: () => CTX });
});

afterEach(() => {
  db.close();
});

test("a pasted 8-word run from the ticket body is a text match naming the item and service", () => {
  const input = `fyi: ${TICKET_RUN}, thanks`;
  const m = matchText(db, CTX, input).filter((x) => x.kind === "text");
  expect(m).toEqual([
    {
      kind: "text",
      itemId: "zendesk:1",
      service: "zendesk",
      start: input.indexOf("Please"),
      end: input.indexOf(",", 5),
    },
  ]);
});

test("a common phrase also in guard_common matches nothing", () => {
  expect(matchText(db, CTX, `> ${COMMON_RUN}`)).toEqual([]);
});

test("identifiers match by kind; text: false skips the runs", () => {
  const input = `Jane Doe wrote from JANE@cust.com: ${TICKET_RUN}`;
  const kinds = matchText(db, CTX, input, { text: false }).map((m) => [m.kind, m.itemId]);
  expect(kinds).toEqual([
    ["name", "zendesk:1"],
    ["email", "zendesk:1"],
  ]);
  expect(matchText(db, CTX, input).map((m) => m.kind)).toContain("text");
});

test("unknown values match nothing", () => {
  expect(matchText(db, CTX, "bob@acme.io and Pull Request 4155550100")).toEqual([]);
});
