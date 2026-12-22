import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import {
  briefItems,
  recordItems,
  seedErasureScenario,
} from "../incident/__fixtures__/erasure-seed.ts";
import { listChatReadMarkers, setChatReadMarkerRows } from "./chat-read-marker-store.ts";
import { isAllowedMetaKey, LocalIndex } from "./local-index.ts";
import { makeIndex, makeItem } from "./testing/local-index.test-helpers.ts";

// ---------------------------------------------------------------------------
// audit methods
// ---------------------------------------------------------------------------

describe("LocalIndex audit methods", () => {
  test("listAudit returns entries in reverse order", () => {
    const idx = makeIndex();
    idx.recordAudit({
      actionType: "fs.read",
      hitlStatus: "not_required",
      actionJson: "{}",
      timestamp: 1,
    });
    idx.recordAudit({
      actionType: "fs.write",
      hitlStatus: "approved",
      actionJson: "{}",
      timestamp: 2,
    });
    const entries = idx.listAudit(10);
    expect(entries[0]?.actionType).toBe("fs.write");
    expect(entries[1]?.actionType).toBe("fs.read");
  });

  test("listAudit and listAuditWithChain return a standing_approved row (the fourth status, SA1)", () => {
    const idx = makeIndex();
    idx.recordAudit({
      actionType: "gmail.thread.archive",
      hitlStatus: "standing_approved",
      actionJson: "{}",
      timestamp: 5,
    });
    expect(idx.listAudit(10)[0]?.hitlStatus).toBe("standing_approved");
    expect(idx.listAuditWithChain(10)[0]?.hitlStatus).toBe("standing_approved");
  });

  test("a stored status outside the four is corrupt and throws", () => {
    const idx = makeIndex();
    idx.rawDb.run("DROP TABLE audit_log");
    idx.rawDb.run(
      "CREATE TABLE audit_log (id INTEGER PRIMARY KEY, action_type TEXT, hitl_status TEXT, action_json TEXT, timestamp INTEGER, row_hash TEXT, prev_hash TEXT)",
    );
    idx.rawDb.run("INSERT INTO audit_log VALUES (1, 'x', 'bogus', '{}', 1, 'h', 'p')");
    expect(() => idx.listAudit(10)).toThrow(/invalid hitl_status/);
  });

  test("listAudit limit is clamped to [1, 1000]", () => {
    const idx = makeIndex();
    idx.recordAudit({ actionType: "x", hitlStatus: "approved", actionJson: "{}", timestamp: 1 });
    // limit=0 → clamped to 1
    const entries = idx.listAudit(0);
    expect(entries).toHaveLength(1);
  });

  test("listAuditWithChain includes rowHash and prevHash", () => {
    const idx = makeIndex();
    idx.recordAudit({
      actionType: "a.b",
      hitlStatus: "rejected",
      actionJson: "{}",
      timestamp: 100,
    });
    const entries = idx.listAuditWithChain(1);
    expect(entries[0]?.rowHash).toMatch(/^[0-9a-f]{64}$/);
    expect(typeof entries[0]?.prevHash).toBe("string");
  });

  test("listAuditWithChain returns the entry fields, then the chain hashes, in that key order", () => {
    // `commands/data-export.ts` writes this array through JSON.stringify, so the key order is
    // part of the exported file's bytes.
    const idx = makeIndex();
    idx.recordAudit({ actionType: "a.b", hitlStatus: "approved", actionJson: "{}", timestamp: 7 });
    const [entry] = idx.listAuditWithChain(1);
    expect(Object.keys(entry ?? {})).toEqual([
      "id",
      "actionType",
      "hitlStatus",
      "actionJson",
      "timestamp",
      "rowHash",
      "prevHash",
    ]);
    expect(entry).toMatchObject({
      actionType: "a.b",
      hitlStatus: "approved",
      actionJson: "{}",
      timestamp: 7,
    });
  });

  test("both audit readers refuse a row whose hitl_status is outside the union", () => {
    const idx = makeIndex();
    const db = idx.getDatabase();
    // The column is CHECK-constrained to the same union, so an INSERT cannot produce this row while
    // the constraint is enforced; lift it for this one INSERT to reach the readers' own guard.
    db.run("PRAGMA ignore_check_constraints = ON");
    db.run(
      "INSERT INTO audit_log (action_type, hitl_status, action_json, timestamp) VALUES (?, ?, ?, ?)",
      ["x.y", "maybe", "{}", 1],
    );
    db.run("PRAGMA ignore_check_constraints = OFF");
    expect(() => idx.listAudit(10)).toThrow("Corrupt audit_log row: invalid hitl_status");
    expect(() => idx.listAuditWithChain(10)).toThrow("Corrupt audit_log row: invalid hitl_status");
  });

  test("getAuditSummary aggregates by outcome and service prefix", () => {
    const idx = makeIndex();
    idx.recordAudit({
      actionType: "drive.read",
      hitlStatus: "not_required",
      actionJson: "{}",
      timestamp: 1,
    });
    idx.recordAudit({
      actionType: "drive.write",
      hitlStatus: "approved",
      actionJson: "{}",
      timestamp: 2,
    });
    idx.recordAudit({
      actionType: "slack.post",
      hitlStatus: "rejected",
      actionJson: "{}",
      timestamp: 3,
    });
    const summary = idx.getAuditSummary();
    expect(summary.total).toBe(3);
    expect(summary.byOutcome["not_required"]).toBe(1);
    expect(summary.byOutcome["approved"]).toBe(1);
    expect(summary.byOutcome["rejected"]).toBe(1);
    expect(summary.byService["drive"]).toBe(2);
    expect(summary.byService["slack"]).toBe(1);
  });

  test("getAuditSummary returns zeros on empty audit log", () => {
    const idx = makeIndex();
    const summary = idx.getAuditSummary();
    expect(summary.total).toBe(0);
    expect(Object.keys(summary.byOutcome)).toHaveLength(0);
  });
});

// ---------------------------------------------------------------------------
// getAuditVerifiedThroughId / setAuditVerifiedThroughId
// ---------------------------------------------------------------------------

describe("LocalIndex.getAuditVerifiedThroughId / setAuditVerifiedThroughId", () => {
  test("getAuditVerifiedThroughId returns 0 when not set", () => {
    const idx = makeIndex();
    expect(idx.getAuditVerifiedThroughId()).toBe(0);
  });

  test("setAuditVerifiedThroughId persists and getAuditVerifiedThroughId retrieves it", () => {
    const idx = makeIndex();
    idx.setAuditVerifiedThroughId(42);
    expect(idx.getAuditVerifiedThroughId()).toBe(42);
  });

  test("setAuditVerifiedThroughId with negative value is clamped to 0", () => {
    const idx = makeIndex();
    idx.setAuditVerifiedThroughId(-5);
    expect(idx.getAuditVerifiedThroughId()).toBe(0);
  });

  test("setAuditVerifiedThroughId is upserted (second call overwrites)", () => {
    const idx = makeIndex();
    idx.setAuditVerifiedThroughId(10);
    idx.setAuditVerifiedThroughId(20);
    expect(idx.getAuditVerifiedThroughId()).toBe(20);
  });
});

// ---------------------------------------------------------------------------
// getMeta / setMeta whitelist branches
// ---------------------------------------------------------------------------

describe("LocalIndex.getMeta / setMeta", () => {
  test("setMeta accepts whitelisted key and getMeta reads it back", () => {
    const idx = makeIndex();
    idx.setMeta("onboarding_completed", "2026-06-12T00:00:00Z");
    expect(idx.getMeta("onboarding_completed")).toBe("2026-06-12T00:00:00Z");
  });

  test("getMeta returns null for whitelisted but unset key", () => {
    const idx = makeIndex();
    expect(idx.getMeta("onboarding_completed")).toBeNull();
  });

  test("getMeta throws for key not in whitelist", () => {
    const idx = makeIndex();
    expect(() => idx.getMeta("vault_master_key")).toThrow(/whitelist/);
  });

  test("setMeta throws for key not in whitelist", () => {
    const idx = makeIndex();
    expect(() => idx.setMeta("nimbus_config", "x")).toThrow(/whitelist/);
  });

  test("setMeta is upserted — second call overwrites", () => {
    const idx = makeIndex();
    idx.setMeta("onboarding_completed", "v1");
    idx.setMeta("onboarding_completed", "v2");
    expect(idx.getMeta("onboarding_completed")).toBe("v2");
  });
});

// ---------------------------------------------------------------------------
// meta whitelist (isAllowedMetaKey)
// ---------------------------------------------------------------------------

describe("isAllowedMetaKey", () => {
  test("returns true for onboarding_completed", () => {
    expect(isAllowedMetaKey("onboarding_completed")).toBe(true);
  });

  test("returns true for role_pack_card_dismissed (the desktop's once-only role-pack card)", () => {
    expect(isAllowedMetaKey("role_pack_card_dismissed")).toBe(true);
  });

  test("returns false for arbitrary keys", () => {
    expect(isAllowedMetaKey("vault_key")).toBe(false);
    expect(isAllowedMetaKey("")).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// close()
// ---------------------------------------------------------------------------

describe("LocalIndex.close", () => {
  test("close does not throw on a healthy database", () => {
    const db = new Database(":memory:");
    LocalIndex.ensureSchema(db);
    const idx = new LocalIndex(db);
    expect(() => idx.close()).not.toThrow();
  });
});

// ---------------------------------------------------------------------------
// LAN peer full lifecycle (grantLanWrite / revokeLanWrite / removeLanPeer)
// ---------------------------------------------------------------------------

describe("LocalIndex LAN peer write grant/revoke/remove", () => {
  test("grantLanWrite sets write_allowed=1", () => {
    const idx = makeIndex();
    const pub = new Uint8Array(32).fill(1);
    idx.addLanPeer({ peerId: "peer-g", peerPubkey: pub, direction: "inbound" });
    idx.grantLanWrite("peer-g");
    expect(idx.getLanPeerByPubkey(pub)?.write_allowed).toBe(1);
  });

  test("revokeLanWrite sets write_allowed=0 after grant", () => {
    const idx = makeIndex();
    const pub = new Uint8Array(32).fill(2);
    idx.addLanPeer({ peerId: "peer-r", peerPubkey: pub, direction: "inbound" });
    idx.grantLanWrite("peer-r");
    idx.revokeLanWrite("peer-r");
    expect(idx.getLanPeerByPubkey(pub)?.write_allowed).toBe(0);
  });

  test("removeLanPeer removes the row and known namespaces cascade", () => {
    const idx = makeIndex();
    const pub = new Uint8Array(32).fill(3);
    idx.addLanPeer({ peerId: "peer-rm", peerPubkey: pub, direction: "outbound" });
    idx.removeLanPeer("peer-rm");
    expect(idx.getLanPeerByPubkey(pub)).toBeUndefined();
  });

  test("listLanPeers returns all peers ordered by paired_at", () => {
    const idx = makeIndex();
    idx.addLanPeer({
      peerId: "peer-A",
      peerPubkey: new Uint8Array(32).fill(4),
      direction: "inbound",
    });
    idx.addLanPeer({
      peerId: "peer-B",
      peerPubkey: new Uint8Array(32).fill(5),
      direction: "outbound",
    });
    const peers = idx.listLanPeers();
    expect(peers).toHaveLength(2);
  });

  test("addLanPeer with all optional fields populates them", () => {
    const idx = makeIndex();
    const pub = new Uint8Array(32).fill(6);
    idx.addLanPeer({
      peerId: "peer-full",
      peerPubkey: pub,
      direction: "inbound",
      hostIp: "10.0.0.1",
      hostPort: 7475,
      displayName: "Test Device",
    });
    const peer = idx.getLanPeerByPubkey(pub);
    expect(peer?.host_ip).toBe("10.0.0.1");
    expect(peer?.host_port).toBe(7475);
    expect(peer?.display_name).toBe("Test Device");
  });

  test("addLanPeer without optional fields stores nulls", () => {
    const idx = makeIndex();
    const pub = new Uint8Array(32).fill(7);
    idx.addLanPeer({ peerId: "peer-min", peerPubkey: pub, direction: "outbound" });
    const peer = idx.getLanPeerByPubkey(pub);
    expect(peer?.host_ip).toBeNull();
    expect(peer?.host_port).toBeNull();
    expect(peer?.display_name).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// removeConnectorIndexData
// ---------------------------------------------------------------------------

describe("LocalIndex.removeConnectorIndexData", () => {
  test("returns count of removed items and clears all state", () => {
    const idx = makeIndex();
    const now = Date.now();
    idx.ensureConnectorSchedulerRegistration("dropbox", 60000, now);
    idx.upsert(makeItem({ id: "d1", service: "dropbox", name: "Dropbox file 1" }));
    idx.upsert(makeItem({ id: "d2", service: "dropbox", name: "Dropbox file 2" }));
    const count = idx.removeConnectorIndexData("dropbox");
    expect(count).toBe(2);
    expect(idx.persistedConnectorStatuses("dropbox")).toEqual([]);
    expect(idx.search({ service: "dropbox" })).toEqual([]);
  });

  test("removes the service's item_history rows (Phase 10 IC1) and no other service's", () => {
    const idx = makeIndex();
    for (const service of ["dropbox", "jira"]) {
      idx.rawDb.run(
        `INSERT INTO item_history (item_id, service, type, key, observed_at_ms)
         VALUES (?, ?, 'x', '__created', 1)`,
        [`${service}:1`, service],
      );
    }
    idx.removeConnectorIndexData("dropbox");
    expect(idx.rawDb.query("SELECT service FROM item_history").all()).toEqual([
      { service: "jira" },
    ]);
  });

  test("removes the service's Slack read markers and no other service's", () => {
    const idx = makeIndex();
    const marker = { channelId: "C1", channelKind: "im", lastReadTs: "1700000000.000001" } as const;
    setChatReadMarkerRows(idx.rawDb, "slack", [marker], undefined, 1);
    idx.rawDb.run(
      "INSERT INTO chat_read_marker (service, channel_id, channel_kind, last_read_ts, captured_at) VALUES ('other', 'C1', 'im', '1700000000.000001', 1)",
    );
    idx.removeConnectorIndexData("slack");
    expect(listChatReadMarkers(idx.rawDb, "slack")).toEqual([]);
    expect(listChatReadMarkers(idx.rawDb, "other")).toHaveLength(1);
  });

  test("returns 0 when connector has no items", () => {
    const idx = makeIndex();
    const now = Date.now();
    idx.ensureConnectorSchedulerRegistration("empty-svc", 60000, now);
    const count = idx.removeConnectorIndexData("empty-svc");
    expect(count).toBe(0);
  });
});

// ---------------------------------------------------------------------------
// FTS edge cases — ftsTitleMatchQuery
// ---------------------------------------------------------------------------

describe("ftsTitleMatchQuery edge cases (via searchRanked)", () => {
  test("multi-token FTS query matches items with both tokens", () => {
    const idx = makeIndex();
    idx.upsert(makeItem({ id: "fts1", name: "Annual budget planning" }));
    idx.upsert(makeItem({ id: "fts2", name: "Budget forecast" }));
    const results = idx.searchRanked({ name: "annual budget" }, {});
    expect(results.some((r) => r.id === "fts1")).toBe(true);
  });

  test("FTS query with double-quote in name is escaped", () => {
    const idx = makeIndex();
    idx.upsert(makeItem({ id: "fts3", name: 'File with "quotes"' }));
    // Should not throw — the quote is escaped in the FTS query
    expect(() => idx.searchRanked({ name: 'with "quotes"' }, {})).not.toThrow();
  });
});

describe("LocalIndex.removeConnectorIndexData - incident records (Phase 10 IC3)", () => {
  test("deletes the records citing the service in any version and their pushed briefs, in one transaction", () => {
    const idx = makeIndex();
    seedErasureScenario(idx.rawDb);
    idx.rawDb.run(
      "INSERT INTO item (id, service, type, external_id, title, modified_at, synced_at) VALUES ('slack:1','slack','message','1','t',1,1)",
    );
    idx.removeConnectorIndexData("slack");
    expect(recordItems(idx.rawDb)).toEqual(["sentry:S1"]);
    expect(briefItems(idx.rawDb)).toEqual(["bigeye:OLD-NO-RECORD", "sentry:S1"]);
  });

  test("a failing brief delete rolls the item delete back", () => {
    const idx = makeIndex();
    seedErasureScenario(idx.rawDb);
    idx.rawDb.run(
      "INSERT INTO item (id, service, type, external_id, title, modified_at, synced_at) VALUES ('slack:1','slack','message','1','t',1,1)",
    );
    idx.rawDb.run(
      "CREATE TRIGGER boom BEFORE DELETE ON pushed_brief BEGIN SELECT RAISE(ABORT, 'forced'); END",
    );
    expect(() => idx.removeConnectorIndexData("slack")).toThrow("forced");
    expect(idx.rawDb.query("SELECT count(*) AS n FROM item WHERE service = 'slack'").get()).toEqual(
      {
        n: 1,
      },
    );
    expect(recordItems(idx.rawDb)).toHaveLength(3);
  });

  test("removing pagerduty deletes its records, versions and briefs by the key prefix", () => {
    const idx = makeIndex();
    seedErasureScenario(idx.rawDb);
    idx.removeConnectorIndexData("pagerduty");
    expect(recordItems(idx.rawDb)).toEqual(["jira:J1", "sentry:S1"]);
    expect(briefItems(idx.rawDb)).toEqual(["bigeye:OLD-NO-RECORD", "jira:J1", "sentry:S1"]);
  });
});
