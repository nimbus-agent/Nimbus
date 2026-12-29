import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { memVault, newIndex } from "../../test/fixtures/data-test-helpers.ts";
import type { ToolExecutor } from "../engine/executor.ts";
import { CURRENT_SCHEMA_VERSION } from "../index/local-index.ts";
import { _addTestKdfProfile } from "../util/argon2-kdf.ts";
import { dispatchDataRpc } from "./data-rpc.ts";
import { tryDispatchDataRpc } from "./server/dispatchers/local-surface-rpcs.ts";
import { makeCtx } from "./server/testing/dispatchers.test-helpers.ts";
import type { GatewayStopHandler } from "./stop-rpc.ts";

// A staged index loads at the next gateway start, and a restart rejects a waiting approval. The
// desktop app sees only its own inbox, so `data.import` reports the count across every session.

const testKdf = { t: 1, m: 1024, p: 1 } as const;
let restoreKdf: () => void = () => undefined;
beforeAll(() => {
  restoreKdf = _addTestKdfProfile({ ...testKdf });
});
afterAll(() => restoreKdf());

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});
function scratch(tag: string): string {
  const d = mkdtempSync(join(tmpdir(), `nimbus-rpc-approvals-${tag}-`));
  dirs.push(d);
  return d;
}

const approvingExecutor = (): ToolExecutor =>
  ({
    gate: async () => "proceed" as const,
    execute: async () => ({ status: "ok" as const }),
  }) as unknown as ToolExecutor;

async function exportBundle(includeIndex: boolean): Promise<string> {
  const bundlePath = join(scratch("out"), "bundle.tar.gz");
  await dispatchDataRpc(
    "data.export",
    { output: bundlePath, passphrase: "pw", includeIndex },
    {
      index: newIndex(),
      vault: memVault(),
      platform: "linux",
      nimbusVersion: "0.1.0",
      schemaVersion: CURRENT_SCHEMA_VERSION,
      kdfParams: testKdf,
      toolExecutor: approvingExecutor(),
      ...(includeIndex ? { dataDir: scratch("export-data") } : {}),
    },
  );
  return bundlePath;
}

async function importValue(bundlePath: string): Promise<Record<string, unknown>> {
  const out = await dispatchDataRpc(
    "data.import",
    { bundlePath, passphrase: "pw" },
    {
      index: newIndex(),
      vault: memVault(),
      platform: "linux",
      nimbusVersion: "0.1.0",
      kdfParams: testKdf,
      dataDir: scratch("import-data"),
      pendingApprovals: () => 2,
    },
  );
  if (out.kind !== "hit") throw new Error("data.import was not handled");
  return out.value as Record<string, unknown>;
}

describe("data.import reports the approvals waiting in every session", () => {
  test("with a staged index", async () => {
    const value = await importValue(await exportBundle(true));
    expect(value).toMatchObject({ indexRestorePending: true, pendingApprovals: 2 });
  });

  test("not when no index is staged, since nothing needs a restart", async () => {
    const value = await importValue(await exportBundle(false));
    expect(value["indexRestorePending"]).toBe(false);
    expect("pendingApprovals" in value).toBe(false);
  });

  // `gateway.stop` refuses while an infrastructure change runs, so the desktop app must not promise a restart.
  test("a running infrastructure change counts as one more", async () => {
    const running = [{ what: "Terraform apply", startedAt: 1 }];
    const importWith = async (stopHandler?: GatewayStopHandler): Promise<unknown> => {
      const { ctx } = makeCtx({
        localIndex: newIndex(),
        vault: memVault(),
        dataDir: scratch("import-data"),
        ...(stopHandler === undefined ? {} : { stopHandler }),
      });
      const params = { bundlePath: await exportBundle(true), passphrase: "pw" };
      return await tryDispatchDataRpc(ctx, "data.import", params, "c1");
    };
    const refusing: GatewayStopHandler = {
      runningChanges: () => running,
      request: () => ({ stopping: false, changes: running }),
    };
    expect(await importWith()).toMatchObject({ indexRestorePending: true, pendingApprovals: 0 });
    expect(await importWith(refusing)).toMatchObject({ pendingApprovals: 1 });
  });
});
