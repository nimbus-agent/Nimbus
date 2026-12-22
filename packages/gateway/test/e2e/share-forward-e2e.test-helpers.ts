import { Database } from "bun:sqlite";
import nacl from "tweetnacl";
import { SHARE_INBOX_V43_SQL } from "../../src/index/share-inbox-v43-sql.ts";
import type { ShareBody } from "../../src/share/share-format.ts";

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/** Build an Ed25519 keypair from a deterministic 32-byte seed. */
export function edKp(byte: number): { privkeyB64: string; pubkeyB64: string } {
  const seed = new Uint8Array(32).fill(byte);
  const kp = nacl.sign.keyPair.fromSeed(seed);
  return {
    privkeyB64: Buffer.from(seed).toString("base64"),
    pubkeyB64: Buffer.from(kp.publicKey).toString("base64"),
  };
}

/** Minimal valid share body for a given origin label + keypair. */
export function makeShareBody(
  label: string,
  kp: { pubkeyB64: string },
  sessionId = "s1",
): ShareBody {
  return {
    kind: "transcript",
    sessionId,
    createdAt: Date.now(),
    expiresAt: null,
    redactionSet: [],
    origin: { label, pubkey: kp.pubkeyB64 },
    turns: [{ role: "user", text: "hello", timestamp: Date.now() }],
    toolCalls: [],
  };
}

/**
 * Create a minimal in-memory DB with the share_inbox table (V43) for a receiver gateway.
 * We use V43 schema directly rather than the full runIndexedSchemaMigrations because the
 * test only needs the share_inbox table (full migration takes ~300ms and is not the SUT here).
 */
export function makeShareInboxDb(): Database {
  const db = new Database(":memory:");
  db.exec(SHARE_INBOX_V43_SQL);
  return db;
}

/**
 * Deadline-poll: calls `probe()` at 50ms intervals until it returns non-undefined or `ms` elapses.
 * Never fixed-sleeps: follows the `waitForNotify`/`until` pattern from share-e2e + tribal-e2e.
 */
export async function until<T>(probe: () => T | undefined, what: string, ms = 10_000): Promise<T> {
  const deadline = Date.now() + ms;
  for (;;) {
    const v = probe();
    if (v !== undefined) return v;
    if (Date.now() > deadline) throw new Error(`timed out waiting for: ${what}`);
    await new Promise((r) => setTimeout(r, 50));
  }
}
