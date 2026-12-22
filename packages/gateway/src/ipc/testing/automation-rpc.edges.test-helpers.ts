import { Database } from "bun:sqlite";
import { afterEach } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { preT2DisabledRegistry } from "../../extensions/hard-disable.ts";
import { LocalIndex } from "../../index/local-index.ts";
import { setGatewayEventBroadcast } from "../gateway-events.ts";
export async function rejectionOf(p: Promise<unknown>): Promise<unknown> {
  return await p.then(
    (v) => new Error(`resolved: ${JSON.stringify(v)}`),
    (e: unknown) => e,
  );
}

/** One test file's own state and hooks. Call it once, at the top of the file. */
export function setupAutomationRpcEdgesTests() {
  /**
   * `automation-rpc.ts` paths `automation-rpc.test.ts` does not reach: a REAL extension install
   * through the RPC (unsigned, and signed with an explicit publisher key), the `extension.update`
   * outcomes the `extension.stateChanged` event must carry, the pre-T2 and `_prev/` decorations of
   * `extension.list`/`info`, the sync fetcher/dry-run defaults, and the numeric-param refusals.
   */
  const openDbs: Database[] = [];

  const tempDirs: string[] = [];

  afterEach(() => {
    setGatewayEventBroadcast(undefined);
    preT2DisabledRegistry.reset();
    for (const db of openDbs.splice(0)) db.close();
    for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  function indexDb(): Database {
    const db = new Database(":memory:");
    LocalIndex.ensureSchema(db);
    openDbs.push(db);
    return db;
  }

  function tempDir(prefix: string): string {
    const dir = mkdtempSync(join(tmpdir(), prefix));
    tempDirs.push(dir);
    return dir;
  }

  return { indexDb, tempDir };
}
