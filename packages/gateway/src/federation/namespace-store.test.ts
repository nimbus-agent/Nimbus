import { Database } from "bun:sqlite";
import { afterEach, beforeEach, expect, test } from "bun:test";
import { runIndexedSchemaMigrations } from "../index/migrations/runner.ts";
import { NamespaceStore } from "./namespace-store.ts";

let db: Database;
let store: NamespaceStore;
beforeEach(() => {
  db = new Database(":memory:");
  runIndexedSchemaMigrations(db, 33);
  store = new NamespaceStore(db);
});
afterEach(() => db.close());

test("publish creates a namespace with declared filters", () => {
  store.publish("project:zurich", [
    { kind: "service", value: "github" },
    { kind: "type", value: "pull_request" },
  ]);
  const ns = store.getByName("project:zurich");
  expect(ns?.name).toBe("project:zurich");
  expect(ns?.filters).toEqual([
    { kind: "service", value: "github" },
    { kind: "type", value: "pull_request" },
  ]);
});

test("grant + getGrant returns an active grant; revoke makes it inactive", () => {
  store.publish("project:zurich", [{ kind: "type", value: "pull_request" }]);
  store.grant("project:zurich", "peerA", "viewer", false);
  const g = store.getActiveGrant("project:zurich", "peerA");
  expect(g?.role).toBe("viewer");
  expect(g?.standingConsent).toBe(false);

  store.revoke("project:zurich", "peerA");
  expect(store.getActiveGrant("project:zurich", "peerA")).toBeUndefined();
});

test("getActiveGrant returns undefined for an unknown peer or namespace", () => {
  expect(store.getActiveGrant("nope", "peerA")).toBeUndefined();
});

test("declaredTypes returns only the 'type' filters", () => {
  store.publish("p", [
    { kind: "service", value: "github" },
    { kind: "type", value: "pull_request" },
    { kind: "type", value: "issue" },
  ]);
  expect(store.declaredTypes("p").sort((a, b) => a.localeCompare(b))).toEqual([
    "issue",
    "pull_request",
  ]);
  expect(store.declaredServices("p")).toEqual(["github"]);
});

test("re-publish replaces the filter set idempotently (upsert)", () => {
  store.publish("p", [{ kind: "type", value: "pull_request" }]);
  store.publish("p", [{ kind: "type", value: "issue" }]);
  expect(store.declaredTypes("p")).toEqual(["issue"]);
});

test("grant with standing consent round-trips standingConsent=true", () => {
  store.publish("project:zurich", [{ kind: "type", value: "pull_request" }]);
  store.grant("project:zurich", "peerA", "owner", true);
  const g = store.getActiveGrant("project:zurich", "peerA");
  expect(g?.standingConsent).toBe(true);
  expect(g?.role).toBe("owner");
});

test("revokeAllForPeer revokes every active grant a peer holds and returns the count", () => {
  store.publish("ns1", [{ kind: "type", value: "issue" }]);
  store.publish("ns2", [{ kind: "type", value: "pull_request" }]);
  store.grant("ns1", "peerA", "viewer", false);
  store.grant("ns2", "peerA", "owner", true);
  store.grant("ns1", "peerB", "viewer", false);

  const revoked = store.revokeAllForPeer("peerA");
  expect(revoked).toBe(2);
  expect(store.getActiveGrant("ns1", "peerA")).toBeUndefined();
  expect(store.getActiveGrant("ns2", "peerA")).toBeUndefined();
  // peerB's grant is untouched.
  expect(store.getActiveGrant("ns1", "peerB")?.role).toBe("viewer");
  // Idempotent: a second sweep revokes nothing.
  expect(store.revokeAllForPeer("peerA")).toBe(0);
});

test("publish with an empty filter set yields a namespace with no declared types/services", () => {
  store.publish("empty", []);
  expect(store.getByName("empty")?.filters).toEqual([]);
  expect(store.declaredTypes("empty")).toEqual([]);
  expect(store.declaredServices("empty")).toEqual([]);
});

test("revokeAll revokes a grant whose peer has no LAN pairing and lists its peer", () => {
  store.publish("ns1", [{ kind: "type", value: "issue" }]);
  store.publish("ns2", [{ kind: "type", value: "pull_request" }]);
  store.grant("ns1", "unpairedPeer", "viewer", false);
  store.grant("ns2", "unpairedPeer", "owner", true);
  store.grant("ns1", "peerB", "viewer", false);
  store.revoke("ns1", "peerB", 1);

  const res = store.revokeAll(5000);
  expect(res.count).toBe(2);
  expect(res.peers).toEqual(["unpairedPeer"]);
  expect(store.getActiveGrant("ns1", "unpairedPeer")).toBeUndefined();
  expect(store.getActiveGrant("ns2", "unpairedPeer")).toBeUndefined();
});

test("revokeAll on empty tables returns zero", () => {
  expect(store.revokeAll(1)).toEqual({ peers: [], count: 0 });
});
