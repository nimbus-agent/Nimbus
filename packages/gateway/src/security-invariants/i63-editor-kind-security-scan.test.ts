/**
 * I63, the secret scan: `security.scan` and `security.scanCancel` are the owner's (`cli`, `ui`, `editor`),
 * their notifications reach the starting connection only, and only it may cancel. Behaviour is pinned in
 * `ipc/server/dispatchers/security-scan-owner.test.ts` and, over the real IPC server, its `.ipc.test.ts`;
 * these source pins fail if the dispatcher stops routing through the gate, the unicast or the owner check.
 */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const CORE_RPCS = join(import.meta.dir, "..", "ipc", "server", "dispatchers", "core-rpcs.ts");

function securityDispatcherBody(): string {
  const src = readFileSync(CORE_RPCS, "utf8");
  const start = src.indexOf("export async function tryDispatchSecurityRpc(");
  expect(start).toBeGreaterThan(-1);
  const end = src.indexOf("\nexport ", start + 1);
  return src.slice(start, end === -1 ? undefined : end);
}

describe("I63 — the secret scan is the owner's", () => {
  test("the dispatcher gates on the connection's own kind before anything else", () => {
    const body = securityDispatcherBody();
    const gate = body.indexOf("requireSecurityScanCaller(method, ctx.getClientKind(clientId))");
    expect(gate).toBeGreaterThan(-1);
    expect(gate).toBeLessThan(body.indexOf("dispatchSecurityRpc("));
    expect(gate).toBeLessThan(body.indexOf("getDatabase()"));
  });

  test("notifications go through the per-client notifier, never a broadcast", () => {
    const body = securityDispatcherBody();
    expect(body).toContain("scanOwners.notifierFor(clientId, ctx.notifyClient)");
    expect(body).not.toContain("broadcastNotification");
  });

  test("a cancel is answered for the owner only, and a started scan records its owner", () => {
    const body = securityDispatcherBody();
    const ownerCheck = body.indexOf("scanOwners.mayCancel(jobId, clientId)");
    expect(ownerCheck).toBeGreaterThan(-1);
    expect(ownerCheck).toBeLessThan(body.indexOf("dispatchSecurityRpc("));
    expect(body).toContain("scanOwners.record(");
  });
});
