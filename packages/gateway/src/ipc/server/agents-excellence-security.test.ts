/**
 * `agents.excellence` on the socket (Phase 12 slice 9). For the owner's CLI or desktop app the brief
 * carries the security lane, so it is delivered to the calling session only (X1b, failing closed with
 * no per-client send) and its synthesis never reaches a remote model (X2). Every other caller keeps
 * the broadcast and the configured synthesis: its brief carries no filled lane.
 */

import { Database } from "bun:sqlite";
import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { buildAgentHttpInvoker } from "../../agent-runs/agent-http-invoke.ts";
import { AgentRunController } from "../../agent-runs/agent-run-store.ts";
import { EXCELLENCE_SECURITY_REFUSAL } from "../../agents/_lib/excellence-disclosures.ts";
import type { SynthesisRouter } from "../../agents/_lib/synthesis-llm.ts";
import { CURRENT_SCHEMA_VERSION, LocalIndex } from "../../index/local-index.ts";
import { runIndexedSchemaMigrations } from "../../index/migrations/runner.ts";
import { createMockVault } from "../../vault/mock.ts";
import { ConsentCoordinatorImpl } from "../consent.ts";
import { createStreamRegistry } from "../engine-ask-stream.ts";
import type { ClientKind } from "./client-kind.ts";
import type { ServerCtx } from "./context.ts";
import { tryDispatchAgentsRpc } from "./dispatchers/core-rpcs.ts";

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function allowRemoteConfigDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "nimbus-excellence-x2-"));
  dirs.push(dir);
  writeFileSync(
    join(dir, "nimbus.toml"),
    '[agents]\nsynthesis = "allow-remote"\n\n[metrics.dora.checkout]\nrepos = ["github:acme/checkout"]\n',
    "utf8",
  );
  return dir;
}

function freshDb(): Database {
  const db = new Database(":memory:");
  runIndexedSchemaMigrations(db, CURRENT_SCHEMA_VERSION);
  return db;
}

/** A router whose only provider is remote; it records every generation it is asked for. */
function remoteRouter(calls: string[]): SynthesisRouter {
  return {
    resolveForSynthesis: async () => ({ providerId: "remote", modelName: "m", isLocal: false }),
    generateMarkdown: async (_prompt, _provider, method = "") => {
      calls.push(method);
      return "rewritten";
    },
  };
}

type Delivery = { broadcasts: string[]; unicasts: string[] };

function ctxFor(
  db: Database,
  kind: ClientKind,
  out: Delivery,
  over: { router?: SynthesisRouter; configDir?: string; perClient?: boolean } = {},
): ServerCtx {
  return {
    options: {
      listenPath: "",
      vault: createMockVault(),
      version: "test",
      localIndex: new LocalIndex(db),
      ...(over.configDir === undefined ? {} : { configDir: over.configDir }),
      ...(over.router === undefined
        ? {}
        : {
            llmRegistry: { llmRouter: over.router } as unknown as NonNullable<
              ServerCtx["options"]["llmRegistry"]
            >,
          }),
    },
    consentImpl: new ConsentCoordinatorImpl(() => undefined),
    startedAtMs: Date.now(),
    streamRegistry: createStreamRegistry(),
    broadcastNotification: (method) => void out.broadcasts.push(method),
    ...(over.perClient === false
      ? {}
      : {
          notifyClient: (_id: string, method: string): boolean => {
            out.unicasts.push(method);
            return true;
          },
        }),
    getAgentInvokeHandler: () => undefined,
    getWorkflowRunHandler: () => undefined,
    getClientKind: () => kind,
  };
}

async function settle(out: Delivery): Promise<void> {
  for (let i = 0; i < 300 && out.broadcasts.length + out.unicasts.length === 0; i++) {
    await Bun.sleep(10);
  }
}

describe("agents.excellence delivery (X1b)", () => {
  test("an owner caller's brief goes to the calling session only, never broadcast", async () => {
    for (const kind of ["cli", "ui"] as const) {
      const out: Delivery = { broadcasts: [], unicasts: [] };
      await tryDispatchAgentsRpc(ctxFor(freshDb(), kind, out), "agents.excellence", {}, "c1");
      await settle(out);
      expect({ kind, ...out }).toEqual({
        kind,
        broadcasts: [],
        unicasts: ["excellence.briefReady"],
      });
    }
  });

  test("with no per-client send, an owner caller's brief is dropped, not broadcast", async () => {
    const out: Delivery = { broadcasts: [], unicasts: [] };
    const ctx = ctxFor(freshDb(), "cli", out, { perClient: false });
    await tryDispatchAgentsRpc(ctx, "agents.excellence", {}, "c1");
    await Bun.sleep(300);
    expect(out).toEqual({ broadcasts: [], unicasts: [] });
  });

  test("a non-owner socket caller (mcp, editor) keeps the broadcast: its brief has no filled lane", async () => {
    for (const kind of ["mcp", "editor"] as const) {
      const out: Delivery = { broadcasts: [], unicasts: [] };
      await tryDispatchAgentsRpc(ctxFor(freshDb(), kind, out), "agents.excellence", {}, "c1");
      await settle(out);
      expect({ kind, ...out }).toEqual({
        kind,
        broadcasts: ["excellence.briefReady"],
        unicasts: [],
      });
    }
  });
});

describe("agents.excellence synthesis under allow-remote (X2)", () => {
  test("an owner caller's brief never reaches a remote provider", async () => {
    const calls: string[] = [];
    const out: Delivery = { broadcasts: [], unicasts: [] };
    const ctx = ctxFor(freshDb(), "cli", out, {
      router: remoteRouter(calls),
      configDir: allowRemoteConfigDir(),
    });
    await tryDispatchAgentsRpc(ctx, "agents.excellence", {}, "c1");
    await settle(out);
    expect(out.unicasts).toEqual(["excellence.briefReady"]);
    expect(calls).toEqual([]);
  });

  test("a non-owner socket caller's brief still may (the lane is refused there)", async () => {
    const calls: string[] = [];
    const out: Delivery = { broadcasts: [], unicasts: [] };
    const ctx = ctxFor(freshDb(), "mcp", out, {
      router: remoteRouter(calls),
      configDir: allowRemoteConfigDir(),
    });
    await tryDispatchAgentsRpc(ctx, "agents.excellence", {}, "c1");
    await settle(out);
    expect(calls).toEqual(["agents.excellence.synthesis"]);
  });

  test("an HTTP caller's brief still may, and its security lane is the refusal", async () => {
    const calls: string[] = [];
    const db = freshDb();
    const runs = new AgentRunController({ nowMs: () => 1 });
    const invoke = buildAgentHttpInvoker({
      db,
      runs,
      configDir: allowRemoteConfigDir(),
      router: remoteRouter(calls),
    });
    const started = await invoke("excellence", {}, "chrome");
    if (!started.ok) throw new Error("the HTTP run did not start");
    for (let i = 0; i < 300 && runs.get(started.runId)?.status === "running"; i++) {
      await Bun.sleep(10);
    }
    expect(calls).toEqual(["agents.excellence.synthesis"]);
    expect(JSON.stringify(runs.get(started.runId))).toContain(EXCELLENCE_SECURITY_REFUSAL);
  });
});
