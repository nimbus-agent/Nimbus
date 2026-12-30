import { Database } from "bun:sqlite";
import { afterEach, beforeEach, expect, test } from "bun:test";
import { LocalIndex } from "./local-index.ts";

const KEY = new Uint8Array(32).fill(5);
const NOW = Date.parse("2026-12-30T12:00:00.000Z");
let db: Database;
let index: LocalIndex;

beforeEach(() => {
  db = new Database(":memory:");
  LocalIndex.ensureSchema(db);
  index = new LocalIndex(db);
  index.addLanPeer({ peerId: "peer:a", peerPubkey: KEY, direction: "outbound" });
});
afterEach(() => db.close());

const seenAt = (): string | null | undefined => index.getLanPeerByPubkey(KEY)?.last_seen_at;
const at = (ms: number): string => new Date(ms).toISOString();

test("a peer's last contact is written, then at most once a minute", () => {
  expect(seenAt()).toBeNull();
  index.noteLanPeerSeen(KEY, NOW);
  expect(seenAt()).toBe(at(NOW));
  index.noteLanPeerSeen(KEY, NOW + 59_999);
  expect(seenAt()).toBe(at(NOW));
  index.noteLanPeerSeen(KEY, NOW + 60_000);
  expect(seenAt()).toBe(at(NOW + 60_000));
});

test("a time from the future, or one that is no time, is replaced", () => {
  index.noteLanPeerSeen(KEY, NOW + 3_600_000);
  index.noteLanPeerSeen(KEY, NOW);
  expect(seenAt()).toBe(at(NOW));
  db.run("UPDATE lan_peers SET last_seen_at = 'yesterday'");
  index.noteLanPeerSeen(KEY, NOW);
  expect(seenAt()).toBe(at(NOW));
});

test("an unknown key adds no row, and a database that refuses the write does not throw", () => {
  index.noteLanPeerSeen(new Uint8Array(32).fill(9), NOW);
  expect(index.listLanPeers()).toHaveLength(1);
  db.run("PRAGMA query_only = ON");
  index.noteLanPeerSeen(KEY, NOW);
  expect(seenAt()).toBeNull();
});
