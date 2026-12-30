/**
 * dispatchers-rethrow-and-miss.unserved-verb.test.ts
 *
 * The MISS arm of the `tryDispatchXRpc` wrappers. A method inside the namespace that the inner
 * handler map does not serve returns the wrapper's skip sentinel (or, for the namespaces that own
 * their prefix outright, a -32601), and must do so WITHOUT touching the subsystem. Where that
 * dependency is observable — the prune approval, the glossary refresher's status, the config dir a
 * filesystem write would land in — the case also proves it was never used; for the rest (a database
 * handle a miss never queries) the sentinel's IDENTITY is the whole claim.
 *
 * Rules: no `mock.module`; no `any`; fakes are typed through `unknown`; real SQLite where a real
 * index is needed.
 */

import { describe, expect, test } from "bun:test";
import { readdirSync } from "node:fs";
import type { GlossaryRefresher } from "../../glossary/glossary-refresh.ts";
import { createMockVault } from "../../vault/mock.ts";
import type { EgressRpcCtx } from "../egress-rpc.ts";
import {
  connectorRpcSkipped,
  metricsRpcSkipped,
  peopleRpcSkipped,
  phase4RpcSkipped,
  preflightRpcSkipped,
} from "./context.ts";
import {
  tryDispatchAutomationRpc,
  tryDispatchConnectorRpc,
  tryDispatchDemoRpc,
  tryDispatchEgressRpc,
  tryDispatchFilesystemRpc,
  tryDispatchGlossaryRpc,
  tryDispatchHitlRpc,
  tryDispatchMetricsRpc,
  tryDispatchPeopleRpc,
  tryDispatchPreflightRpc,
  tryDispatchTeamVaultRpc,
} from "./dispatchers.ts";
import { RpcMethodError } from "./rpc-error.ts";
import { makeCtx, thrownBy } from "./testing/dispatchers-rethrow-and-miss.test-helpers.ts";
import { setupDispatchersWiringTests } from "./testing/dispatchers-wiring.test-helpers.ts";

const { freshIndex, tempDir } = setupDispatchersWiringTests();

// ---------------------------------------------------------------------------
// 2. A verb the handler map does not serve is declined without touching the subsystem
// ---------------------------------------------------------------------------

describe("an unserved verb inside a namespace is declined, not answered", () => {
  test("teamvault.* and hitl.* fall through to the skip sentinel", async () => {
    const ctx = makeCtx({ localIndex: freshIndex() });
    expect(await tryDispatchTeamVaultRpc(ctx, "teamvault.notAVerb", {}, "c1")).toBe(
      phase4RpcSkipped,
    );
    expect(await tryDispatchHitlRpc(ctx, "hitl.notAVerb", {}, "c")).toBe(phase4RpcSkipped);
  });

  test("metrics.* and deploy.* fall through to their OWN sentinels", async () => {
    const ctx = makeCtx({ localIndex: freshIndex(), configDir: tempDir("disp-miss-md-") });
    // Distinct unique symbols, so a group function can never confuse one for phase4RpcSkipped.
    expect(await tryDispatchMetricsRpc(ctx, "metrics.notAVerb", {})).toBe(metricsRpcSkipped);
    expect(await tryDispatchPreflightRpc(ctx, "deploy.notAVerb", {})).toBe(preflightRpcSkipped);
  });

  test("demo.* on a demo-rooted gateway declines an unknown verb", async () => {
    const ctx = makeCtx({
      demo: true,
      localIndex: freshIndex(),
      configDir: tempDir("disp-miss-dc-"),
      dataDir: tempDir("disp-miss-dd-"),
    });
    expect(await tryDispatchDemoRpc(ctx, "demo.notAVerb", {})).toBe(phase4RpcSkipped);
  });

  test("filesystem.* declines an unknown verb and writes no registered-roots file", async () => {
    const configDir = tempDir("disp-miss-fs-");
    const out = await tryDispatchFilesystemRpc(makeCtx({ configDir }), "filesystem.notAVerb", {
      path: configDir,
    });
    expect(out).toBe(phase4RpcSkipped);
    // The config dir starts empty (mkdtemp); a miss that wrote anything there would show up here.
    expect(readdirSync(configDir)).toEqual([]);
  });

  test("egress.* declines an unknown verb without asking for prune approval", async () => {
    const index = freshIndex();
    let approvals = 0;
    const egressRpcCtx: EgressRpcCtx = {
      db: index.getDatabase(),
      vault: createMockVault(),
      now: () => 1,
      requestPruneApproval: async () => {
        approvals++;
        return true;
      },
    };
    expect(await tryDispatchEgressRpc(makeCtx({ egressRpcCtx }), "egress.notAVerb", {}, "c1")).toBe(
      phase4RpcSkipped,
    );
    expect(approvals).toBe(0);
  });

  test("glossary.* declines an unknown verb without reading the refresher's status", async () => {
    let statusReads = 0;
    const refresher = {
      trigger: () => {},
      runNow: () => Promise.reject(new Error("must not be reached")),
      status: () => {
        statusReads++;
        return "idle";
      },
      stop: () => {},
    } as unknown as GlossaryRefresher;
    expect(
      await tryDispatchGlossaryRpc(
        makeCtx({ glossaryRefresher: refresher }),
        "glossary.notAVerb",
        {},
      ),
    ).toBe(phase4RpcSkipped);
    expect(statusReads).toBe(0);
  });

  test("people.* and connector.* fall through to their own sentinels", async () => {
    const ctx = makeCtx({ localIndex: freshIndex() });
    expect(tryDispatchPeopleRpc(ctx, "people.notAVerb", {})).toBe(peopleRpcSkipped);
    expect(await tryDispatchConnectorRpc(ctx, "connector.notAVerb", {}, "c1")).toBe(
      connectorRpcSkipped,
    );
  });

  test("watcher.* / workflow.* / extension.* own their prefix: an unknown verb is -32601", async () => {
    // Unlike the sentinel namespaces above, `dispatchExtensionAutomationRpc` is the LAST stop for
    // these prefixes — `server.ts` returns its value directly — so a miss must be the method-not-
    // found error itself, naming the method the caller sent.
    // All three prefixes, not one: each is its own `startsWith` clause in the routing condition, so
    // dropping any ONE of them sends that namespace's misses to `automationRpcSkipped` instead.
    const ctx = makeCtx({ localIndex: freshIndex() });
    const session = {} as Parameters<typeof tryDispatchAutomationRpc>[2];
    for (const method of ["watcher.notAVerb", "workflow.notAVerb", "extension.notAVerb"]) {
      const thrown = await thrownBy(() => tryDispatchAutomationRpc(ctx, "c1", session, method, {}));
      expect(thrown).toBeInstanceOf(RpcMethodError);
      expect({ method, code: (thrown as RpcMethodError).rpcCode }).toEqual({
        method,
        code: -32601,
      });
      expect((thrown as RpcMethodError).message).toBe(`Method not found: ${method}`);
    }
  });
});
