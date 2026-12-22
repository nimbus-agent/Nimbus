import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { runIndexedSchemaMigrations } from "../index/migrations/runner.ts";
import { NamespaceStore } from "./namespace-store.ts";

let db: Database;
let store: NamespaceStore;

beforeEach(() => {
  db = new Database(":memory:");
  runIndexedSchemaMigrations(db, 33);
  store = new NamespaceStore(db);
  for (const name of ["project:a", "project:b"]) {
    store.publish(name, [{ kind: "type", value: "pull_request" }]);
  }
  store.grant("project:a", "peer-2", "viewer", false);
  store.grant("project:a", "peer-1", "viewer", true);
  store.grant("project:b", "peer-1", "viewer", false);
});
afterEach(() => db.close());

describe("revoking every grant", () => {
  test("the summary names each peer once, in order, and counts grant rows", () => {
    expect(store.activeGrantSummary()).toEqual({ peers: ["peer-1", "peer-2"], count: 3 });
  });

  test("revokeAll revokes what the summary showed, and a second run finds nothing", () => {
    expect(store.revokeAll(5_000)).toEqual({ peers: ["peer-1", "peer-2"], count: 3 });
    expect(store.getActiveGrant("project:a", "peer-1")).toBeUndefined();
    expect(store.getActiveGrant("project:b", "peer-1")).toBeUndefined();
    expect(store.revokeAll(6_000)).toEqual({ peers: [], count: 0 });
  });

  test("revokeAllForPeer leaves the other peers' grants in force", () => {
    expect(store.revokeAllForPeer("peer-1", 5_000)).toBe(2);
    expect(store.revokeAllForPeer("peer-1", 6_000)).toBe(0);
    expect(store.getActiveGrant("project:a", "peer-2")?.peerId).toBe("peer-2");
  });
});
