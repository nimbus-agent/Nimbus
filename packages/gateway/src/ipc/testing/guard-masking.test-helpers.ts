/**
 * Shared by `server/guard-masking.test.ts` and `security-invariants/i67-agent-masking.test.ts`: a real IPC
 * server over an index whose guard fingerprints hold one customer email, and the line-client helpers to talk
 * to it over the real transport.
 */
import { Database } from "bun:sqlite";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { platform, tmpdir } from "node:os";
import { join } from "node:path";
import { dbRun } from "../../db/write.ts";
import { type GuardContext, setGuardContext } from "../../guard/guard-context.ts";
import { rebuildGuardFingerprints } from "../../guard/guard-rebuild.ts";
import { LocalIndex } from "../../index/local-index.ts";
import { createMockVault } from "../../vault/mock.ts";
import { createIpcServer } from "../server/server.ts";
import type { IPCServer } from "../types.ts";
import { LineClient, openSockets } from "./server-connections.test-helpers.ts";

export const GUARD_TEST_CTX: GuardContext = {
  salt: new Uint8Array(32).fill(9),
  own: { domains: new Set(["acme.io"]), addresses: new Set() },
};
export const CUSTOMER_EMAIL = "jane@cust.com";
export const EMAIL_STAND_IN = "<customer-email-1>";
/** The same customer's phone, also fingerprinted. */
export const CUSTOMER_PHONE = "+1 415 555 0100";

const servers: IPCServer[] = [];
const dbs: Database[] = [];
const dirs: string[] = [];

/** Call from the test file's `afterEach`: clears the guard context and closes what `bootMaskingServer` opened. */
export async function cleanUpMaskingServers(): Promise<void> {
  setGuardContext(undefined);
  for (const sock of openSockets.splice(0)) sock.destroy();
  for (const server of servers.splice(0)) await server.stop();
  for (const db of dbs.splice(0)) db.close();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
}

function listenPath(): string {
  if (platform() === "win32") return String.raw`\\.\pipe\nimbus-guard-mask-` + randomUUID();
  const dir = mkdtempSync(join(tmpdir(), "nimbus-guard-mask-"));
  dirs.push(dir);
  return join(dir, "s.sock");
}

/**
 * A server over an index whose fingerprints hold a customer's email and phone, built and current, with the guard context
 * set as boot sets it. `gateway.ping` answers with `contact: jane@cust.com` (its embedding-status extension).
 */
export async function bootMaskingServer(): Promise<{ path: string; server: IPCServer }> {
  const db = new Database(":memory:");
  dbs.push(db);
  LocalIndex.ensureSchema(db);
  dbRun(
    db,
    "INSERT INTO item (id, service, type, external_id, title, body, metadata, modified_at, synced_at) VALUES ('zendesk:1', 'zendesk', 'ticket', '1', 'Help', 'refund please', ?, 1, 1)",
    [JSON.stringify({ requester_email: CUSTOMER_EMAIL, phone: CUSTOMER_PHONE })],
  );
  await rebuildGuardFingerprints(db, GUARD_TEST_CTX, { liveContext: () => GUARD_TEST_CTX });
  setGuardContext(GUARD_TEST_CTX);
  const path = listenPath();
  const server = createIpcServer({
    listenPath: path,
    vault: createMockVault(),
    version: "0.0.0-test",
    localIndex: new LocalIndex(db),
    getEmbeddingStatus: () => ({ contact: CUSTOMER_EMAIL }),
  });
  servers.push(server);
  await server.start();
  return { path, server };
}

export async function rpc(
  client: LineClient,
  method: string,
  params: unknown,
): Promise<Record<string, unknown>> {
  const id = randomUUID();
  client.send({ jsonrpc: "2.0", id, method, params });
  return await client.next((m) => m["id"] === id);
}

export async function declared(path: string, kind: string | undefined): Promise<LineClient> {
  const client = await LineClient.connect(path);
  if (kind !== undefined) await rpc(client, "session.declareKind", { kind });
  return client;
}
