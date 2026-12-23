/**
 * The owner-only briefs' notifications fail closed: a context with no per-client send drops the brief,
 * it never broadcasts it to every session.
 */

import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { CURRENT_SCHEMA_VERSION, LocalIndex } from "../../index/local-index.ts";
import { runIndexedSchemaMigrations } from "../../index/migrations/runner.ts";
import { createMockVault } from "../../vault/mock.ts";
import { ConsentCoordinatorImpl } from "../consent.ts";
import { createStreamRegistry } from "../engine-ask-stream.ts";
import type { ServerCtx } from "./context.ts";
import { tryDispatchAgentsRpc } from "./dispatchers/core-rpcs.ts";

/**
 * A context with no per-client send. `sent` resolves when the dispatcher looks the send up, which it does only to
 * deliver a unicast notification: the deterministic sign that the brief finished and was handed to `notify`.
 */
function ctxWithoutNotifyClient(
  db: Database,
  broadcasts: string[],
  configDir?: string,
): ServerCtx & { sent: Promise<void> } {
  let attempted: () => void = () => undefined;
  const sent = new Promise<void>((resolve) => {
    attempted = resolve;
  });
  const ctx: ServerCtx = {
    options: {
      listenPath: "",
      vault: createMockVault(),
      version: "test",
      localIndex: new LocalIndex(db),
      ...(configDir === undefined ? {} : { configDir }),
    },
    consentImpl: new ConsentCoordinatorImpl(() => undefined),
    startedAtMs: Date.now(),
    streamRegistry: createStreamRegistry(),
    broadcastNotification: (method) => void broadcasts.push(method),
    getAgentInvokeHandler: () => undefined,
    getWorkflowRunHandler: () => undefined,
    getClientKind: () => "cli",
  };
  Object.defineProperty(ctx, "notifyClient", {
    get: () => {
      attempted();
      return undefined;
    },
  });
  return Object.assign(ctx, { sent });
}

describe("agents.security with no per-client send", () => {
  test("never calls broadcastNotification: the brief is dropped, not broadcast", async () => {
    const db = new Database(":memory:");
    runIndexedSchemaMigrations(db, CURRENT_SCHEMA_VERSION);
    const broadcasts: string[] = [];
    const ctx = ctxWithoutNotifyClient(db, broadcasts);
    const out = (await tryDispatchAgentsRpc(ctx, "agents.security", {}, "c1")) as {
      sessionId: string;
    };
    expect(out.sessionId).toMatch(/^security/);
    await ctx.sent;
    expect(broadcasts).toEqual([]);
    db.close();
  });

  test("agents.depsUpdate is unicast too: with no per-client send its brief is dropped", async () => {
    const db = new Database(":memory:");
    runIndexedSchemaMigrations(db, CURRENT_SCHEMA_VERSION);
    const broadcasts: string[] = [];
    const ctx = ctxWithoutNotifyClient(db, broadcasts);
    const out = (await tryDispatchAgentsRpc(ctx, "agents.depsUpdate", { offline: true }, "c1")) as {
      sessionId: string;
    };
    expect(out.sessionId).toMatch(/^deps_/);
    await ctx.sent;
    expect(broadcasts).toEqual([]);
    db.close();
  });

  test("agents.supplyChain is unicast too: with no per-client send its brief is dropped", async () => {
    const configDir = mkdtempSync(join(tmpdir(), "nimbus-supply-"));
    writeFileSync(join(configDir, "nimbus.toml"), '[supply_chain]\nrepos = ["acme/api"]\n');
    const db = new Database(":memory:");
    runIndexedSchemaMigrations(db, CURRENT_SCHEMA_VERSION);
    const broadcasts: string[] = [];
    const ctx = ctxWithoutNotifyClient(db, broadcasts, configDir);
    const out = (await tryDispatchAgentsRpc(
      ctx,
      "agents.supplyChain",
      { target: "acme/api" },
      "c1",
    )) as {
      sessionId: string;
    };
    expect(out.sessionId).toMatch(/^supply_/);
    await ctx.sent;
    expect(broadcasts).toEqual([]);
    db.close();
    rmSync(configDir, { recursive: true, force: true });
  });

  test("another agent still broadcasts (the unicast set is the owner-only briefs)", async () => {
    const db = new Database(":memory:");
    runIndexedSchemaMigrations(db, CURRENT_SCHEMA_VERSION);
    const broadcasts: string[] = [];
    const ctx = ctxWithoutNotifyClient(db, broadcasts);
    await tryDispatchAgentsRpc(ctx, "agents.ownership", {}, "c1");
    for (let i = 0; i < 200 && broadcasts.length === 0; i++) await Bun.sleep(10);
    expect(broadcasts.length).toBeGreaterThan(0);
    db.close();
  });
});
