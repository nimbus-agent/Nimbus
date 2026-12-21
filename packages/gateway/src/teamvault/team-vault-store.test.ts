import { Database } from "bun:sqlite";
import { beforeEach, describe, expect, it } from "bun:test";
import { runIndexedSchemaMigrations } from "../index/migrations/runner.ts";
import { TeamVaultStore } from "./team-vault-store.ts";

function freshDb(): Database {
  const db = new Database(":memory:");
  runIndexedSchemaMigrations(db, 35);
  return db;
}

describe("TeamVaultStore", () => {
  let db: Database;
  let store: TeamVaultStore;
  beforeEach(() => {
    db = freshDb();
    store = new TeamVaultStore(db);
  });

  it("creates an entry and lists it", () => {
    store.createEntry("prod-aws", "aws", "owner", 1000);
    expect(store.listEntries().map((e) => e.entry)).toContain("prod-aws");
  });

  it("grants then checkGrant returns true for the exact (entry,peer,tool)", () => {
    store.createEntry("prod-aws", "aws", "owner", 1000);
    store.grant("prod-aws", "peer:abc", "aws.ec2.instance.stop", 1000);
    expect(store.checkGrant("prod-aws", "peer:abc", "aws.ec2.instance.stop")).toBe(true);
    expect(store.checkGrant("prod-aws", "peer:abc", "aws.lambda.invoke")).toBe(false);
    expect(store.checkGrant("prod-aws", "peer:other", "aws.ec2.instance.stop")).toBe(false);
  });

  it("revoke makes checkGrant return false immediately (live-checked)", () => {
    store.createEntry("prod-aws", "aws", "owner", 1000);
    store.grant("prod-aws", "peer:abc", "aws.ec2.instance.stop", 1000);
    store.revoke("prod-aws", "peer:abc", "aws.ec2.instance.stop", 2000);
    expect(store.checkGrant("prod-aws", "peer:abc", "aws.ec2.instance.stop")).toBe(false);
  });

  it("re-grant after revoke re-activates (revoked_at cleared)", () => {
    store.createEntry("prod-aws", "aws", "owner", 1000);
    store.grant("prod-aws", "peer:abc", "aws.ec2.instance.stop", 1000);
    store.revoke("prod-aws", "peer:abc", "aws.ec2.instance.stop", 2000);
    store.grant("prod-aws", "peer:abc", "aws.ec2.instance.stop", 3000);
    expect(store.checkGrant("prod-aws", "peer:abc", "aws.ec2.instance.stop")).toBe(true);
  });

  it("getEntry returns the bound service (drives which connector keys to inject)", () => {
    store.createEntry("prod-aws", "aws", "owner", 1000);
    expect(store.getEntry("prod-aws")?.service).toBe("aws");
    expect(store.getEntry("missing")).toBeUndefined();
  });

  it("createEntry, grant and revoke default their timestamp to now", () => {
    const before = Date.now();
    store.createEntry("prod-aws", "aws", "owner");
    expect(store.getEntry("prod-aws")?.createdAt).toBeGreaterThanOrEqual(before);
    store.grant("prod-aws", "peer:abc", "aws.ec2.instance.stop");
    expect(store.checkGrant("prod-aws", "peer:abc", "aws.ec2.instance.stop")).toBe(true);
    store.revoke("prod-aws", "peer:abc", "aws.ec2.instance.stop");
    expect(store.checkGrant("prod-aws", "peer:abc", "aws.ec2.instance.stop")).toBe(false);
  });

  it("activeGrantSummary lists the distinct peers with an unrevoked grant and counts the grants", () => {
    expect(store.activeGrantSummary()).toEqual({ peers: [], count: 0 });
    store.createEntry("prod-aws", "aws", "owner", 1000);
    store.grant("prod-aws", "peer:b", "aws.ec2.instance.stop", 1000);
    store.grant("prod-aws", "peer:b", "aws.lambda.invoke", 1000);
    store.grant("prod-aws", "peer:a", "aws.lambda.invoke", 1000);
    store.grant("prod-aws", "peer:c", "aws.lambda.invoke", 1000);
    store.revoke("prod-aws", "peer:c", "aws.lambda.invoke", 2000);
    expect(store.activeGrantSummary()).toEqual({ peers: ["peer:a", "peer:b"], count: 3 });
  });

  it("revokeAll revokes every unrevoked grant, returns the count, keeps the rows and is idempotent", () => {
    store.createEntry("prod-aws", "aws", "owner", 1000);
    store.grant("prod-aws", "peer:a", "aws.lambda.invoke", 1000);
    store.grant("prod-aws", "peer:b", "aws.lambda.invoke", 1000);
    expect(store.revokeAll(2000)).toBe(2);
    expect(store.checkGrant("prod-aws", "peer:a", "aws.lambda.invoke")).toBe(false);
    expect(store.activeGrantSummary()).toEqual({ peers: [], count: 0 });
    const rows = db.query<{ n: number }, []>("SELECT COUNT(*) AS n FROM team_vault_grants").get();
    expect(rows?.n).toBe(2);
    expect(store.revokeAll(2500)).toBe(0);
    store.grant("prod-aws", "peer:a", "aws.lambda.invoke", 3000);
    expect(store.revokeAll()).toBe(1);
  });

  it("revokeAllForPeer revokes only that peer's grants and is idempotent", () => {
    store.createEntry("prod-aws", "aws", "owner", 1000);
    store.grant("prod-aws", "peer:a", "aws.lambda.invoke", 1000);
    store.grant("prod-aws", "peer:a", "aws.ec2.instance.stop", 1000);
    store.grant("prod-aws", "peer:b", "aws.lambda.invoke", 1000);
    expect(store.revokeAllForPeer("peer:a", 2000)).toBe(2);
    expect(store.checkGrant("prod-aws", "peer:b", "aws.lambda.invoke")).toBe(true);
    expect(store.revokeAllForPeer("peer:a", 2500)).toBe(0);
    expect(store.revokeAllForPeer("peer:b")).toBe(1);
    expect(store.activeGrantSummary().count).toBe(0);
  });

  it("activeGrantSummary reads zero when the count query yields no row", () => {
    // A stand-in database whose queries answer no rows: the `?? 0` fallback, never undefined.
    const noRow = { query: () => ({ all: () => [], get: () => null }) } as unknown as Database;
    expect(new TeamVaultStore(noRow).activeGrantSummary()).toEqual({ peers: [], count: 0 });
  });
});
