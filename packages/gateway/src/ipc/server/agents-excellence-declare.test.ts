/**
 * `agents.excellence` through the real IPC server (Phase 12 slice 9): the security lane is filled only
 * after the connection declared itself `cli` with a real `session.declareKind` frame, as `nimbus
 * excellence` does first; an undeclared connection is `unknown` and gets the withheld lane. The
 * dispatcher-level tests inject the kind directly; this one drives the handshake the CLI sends.
 */

import { Database } from "bun:sqlite";
import { afterEach, describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { platform, tmpdir } from "node:os";
import { join } from "node:path";

import { snyk } from "../../agents/_lib/__fixtures__/security-seed.ts";
import { EXCELLENCE_SECURITY_REFUSAL } from "../../agents/_lib/excellence-disclosures.ts";
import { CURRENT_SCHEMA_VERSION, LocalIndex } from "../../index/local-index.ts";
import { runIndexedSchemaMigrations } from "../../index/migrations/runner.ts";
import { createMockVault } from "../../vault/mock.ts";
import { LineClient, openSockets } from "../testing/server-connections.test-helpers.ts";
import type { IPCServer } from "../types.ts";
import { createIpcServer } from "./server.ts";

const servers: IPCServer[] = [];
const dirs: string[] = [];
const dbs: Database[] = [];

afterEach(async () => {
  for (const sock of openSockets.splice(0)) sock.destroy();
  for (const server of servers.splice(0)) await server.stop();
  for (const db of dbs.splice(0)) db.close();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

async function boot(): Promise<string> {
  const configDir = mkdtempSync(join(tmpdir(), "nimbus-excellence-declare-"));
  dirs.push(configDir);
  writeFileSync(
    join(configDir, "nimbus.toml"),
    '[metrics.dora.pay]\nrepos = ["github:acme/pay"]\n',
    "utf8",
  );
  let path: string;
  if (platform() === "win32") path = String.raw`\\.\pipe\nimbus-excellence-declare-` + randomUUID();
  else path = join(configDir, "s.sock");
  const db = new Database(":memory:");
  runIndexedSchemaMigrations(db, CURRENT_SCHEMA_VERSION);
  // One open critical finding on the service's repository.
  snyk(db, { id: "1", severity: "Critical", repo: "acme/pay" });
  dbs.push(db);
  const server = createIpcServer({
    listenPath: path,
    vault: createMockVault(),
    version: "0.0.0-test",
    localIndex: new LocalIndex(db),
    configDir,
  });
  servers.push(server);
  await server.start();
  return path;
}

async function rpc(client: LineClient, method: string, params: unknown) {
  const id = randomUUID();
  client.send({ jsonrpc: "2.0", id, method, params });
  return await client.next((m) => m["id"] === id);
}

const isReady = (m: Record<string, unknown>) => m["method"] === "excellence.briefReady";

/** Calls `agents.excellence` and returns this session's brief: its Markdown and its security lane. */
async function excellence(client: LineClient): Promise<{ brief: string; security: unknown }> {
  const reply = await rpc(client, "agents.excellence", {});
  const sessionId = (reply["result"] as { sessionId: string }).sessionId;
  const ready = await client.next(
    (m) => isReady(m) && (m["params"] as { sessionId?: string }).sessionId === sessionId,
  );
  const params = ready["params"] as { brief: string; findings: { security: unknown } };
  return { brief: params.brief, security: params.findings.security };
}

describe("agents.excellence security lane over the real socket", () => {
  test("a connection that declared cli first gets the filled lane", async () => {
    const path = await boot();
    const cli = await LineClient.connect(path);
    await rpc(cli, "session.declareKind", { kind: "cli" });

    const { brief, security } = await excellence(cli);
    expect(security).toEqual({
      ok: true,
      value: [
        {
          id: "pay",
          kind: "counts",
          critical: 1,
          high: 0,
          oldestCritical: expect.objectContaining({ label: "CVE-2024-1" }),
          shared: [],
          uncoveredRepos: [],
        },
      ],
    });
    expect(brief).toContain("## Security");
    expect(brief).not.toContain(EXCELLENCE_SECURITY_REFUSAL);
  });

  test("an undeclared connection (unknown) gets the withheld lane and no counts", async () => {
    const path = await boot();
    const undeclared = await LineClient.connect(path);

    const { brief, security } = await excellence(undeclared);
    expect(security).toEqual({ ok: false, reason: EXCELLENCE_SECURITY_REFUSAL });
    expect(brief).toContain(EXCELLENCE_SECURITY_REFUSAL);
    expect(brief).not.toContain("CVE-2024-1");
  });
});
