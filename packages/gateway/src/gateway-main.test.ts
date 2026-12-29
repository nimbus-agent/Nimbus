import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";

import { agentRequestContext } from "./engine/agent-request-context.ts";
import {
  drainNegationDisclosures,
  recordNegationDisclosure,
} from "./engine/negation-disclosure.ts";
import type { RunAskParams } from "./engine/run-ask.ts";
import { createChatOpsAskEngine } from "./gateway-main.ts";
import { drainToolgenOnShutdown } from "./toolgen/toolgen-shutdown-drain.ts";

// IMPORTANT 1: the ChatOps read path is the only `runAsk` caller not already inside
// `agentRequestContext.run` (the other three sites are `ipc/server/inline-handlers.ts` at
// :96, :215, :350). Without its own request store, a negation tool's refusal/exclusion
// disclosure recorded during the turn has nowhere to land and is silently dropped — see
// `engine/negation-disclosure.ts`'s `store === undefined` branch.
describe("createChatOpsAskEngine", () => {
  test("a disclosure recorded during the turn reaches the reply", async () => {
    // Stand-in for `runAsk`: records a disclosure exactly like a negation tool would, then
    // drains + appends it exactly like `runConversationalAgent`'s `appendNegationDisclosures`
    // does — both only work if this call is running inside an `agentRequestContext` store.
    const fakeRunAsk = async (_params: RunAskParams): Promise<{ reply: string }> => {
      recordNegationDisclosure(
        "findPrsNotTouching could not be verified: no data indexed. sync a connector.",
      );
      const lines = drainNegationDisclosures();
      const suffix = lines.length === 0 ? "" : `\n\n${lines.join("\n")}`;
      return { reply: `ok${suffix}` };
    };

    const engine = createChatOpsAskEngine(
      (query) => ({ input: query }) as RunAskParams,
      fakeRunAsk,
    );

    const reply = await engine("do any open PRs not touch src/?", "eng");
    expect(reply).toContain("ok");
    expect(reply).toContain("findPrsNotTouching could not be verified");
  });

  test("without the wrapper (bare fakeRunAsk call, no request store) the disclosure is dropped", async () => {
    // Sanity check that the harness itself proves something: calling the stand-in OUTSIDE any
    // agentRequestContext store — i.e. skipping the fix — reproduces the original bug.
    const fakeRunAsk = async (_params: RunAskParams): Promise<{ reply: string }> => {
      recordNegationDisclosure("dropped: no store on this turn");
      const lines = drainNegationDisclosures();
      const suffix = lines.length === 0 ? "" : `\n\n${lines.join("\n")}`;
      return { reply: `ok${suffix}` };
    };
    expect(agentRequestContext.getStore()).toBeUndefined();
    const reply = await fakeRunAsk({ input: "x" } as RunAskParams);
    expect(reply.reply).toBe("ok");
    expect(reply.reply).not.toContain("dropped");
  });

  test("each query gets its own params, built fresh per call", async () => {
    const seen: string[] = [];
    const fakeRunAsk = async (params: RunAskParams): Promise<{ reply: string }> => {
      seen.push(params.input);
      return { reply: `echo:${params.input}` };
    };
    const engine = createChatOpsAskEngine(
      (query) => ({ input: query }) as RunAskParams,
      fakeRunAsk,
    );

    expect(await engine("first", "ns")).toBe("echo:first");
    expect(await engine("second", "ns")).toBe("echo:second");
    expect(seen).toEqual(["first", "second"]);
  });
});

// S2 runtime tool generation (I39): "ephemeral means ephemeral" has two halves -- the in-memory
// registry, the on-disk script store, and (Task 5) the Vault credential sweep -- and a drain that
// clears only some of them LOOKS identical to success when all you can see is that the process
// exited cleanly.
describe("drainToolgenOnShutdown", () => {
  test("calls all THREE, in order: registry revoke, on-disk script removal, Vault credential sweep", async () => {
    const calls: string[] = [];
    await drainToolgenOnShutdown({
      revokeAllToolgenRegistrations: async () => {
        calls.push("revokeAll");
      },
      removeAllToolScripts: async (configDir) => {
        calls.push(`removeAllToolScripts:${configDir}`);
      },
      sweepToolgenCredentials: async () => {
        calls.push("sweepCredentials");
        return 0;
      },
      configDir: "/tmp/nimbus-config",
    });
    expect(calls).toEqual([
      "revokeAll",
      "removeAllToolScripts:/tmp/nimbus-config",
      "sweepCredentials",
    ]);
  });

  // The three drops are independent (memory, disk, keychain), and the keychain is the one whose
  // residue OUTLIVES the process. A sequential `await` chain let the weakest step decide the fate
  // of the strongest: a locked ephemeral script on Windows skipped the Vault sweep entirely, and
  // `main()`'s own try/catch then swallowed the rejection and exited, so every generated-tool
  // credential stayed in the OS keychain until some later boot's sweep happened to succeed.
  test("a failure in removeAllToolScripts STILL reaches the credential sweep, and is surfaced afterwards", async () => {
    let revoked = false;
    let swept = false;
    await expect(
      drainToolgenOnShutdown({
        revokeAllToolgenRegistrations: async () => {
          revoked = true;
        },
        removeAllToolScripts: async () => {
          throw new Error("disk error");
        },
        sweepToolgenCredentials: async () => {
          swept = true;
          return 0;
        },
        configDir: "/tmp/nimbus-config",
      }),
    ).rejects.toThrow("disk error");
    // The registry half still ran before the failing half -- shutdown's own try/catch is what
    // makes the overall drain best-effort, not this function.
    expect(revoked).toBe(true);
    // The half that matters: the keychain is swept even though the disk half failed.
    expect(swept).toBe(true);
  });

  test("a failure in the registry revoke STILL reaches removeAllToolScripts and the credential sweep", async () => {
    let scriptsRemoved = false;
    let swept = false;
    await expect(
      drainToolgenOnShutdown({
        revokeAllToolgenRegistrations: async () => {
          throw new Error("registry error");
        },
        removeAllToolScripts: async () => {
          scriptsRemoved = true;
        },
        sweepToolgenCredentials: async () => {
          swept = true;
          return 0;
        },
        configDir: "/tmp/nimbus-config",
      }),
    ).rejects.toThrow("registry error");
    expect(scriptsRemoved).toBe(true);
    expect(swept).toBe(true);
  });

  // Two failures at once: the caller must see the FIRST one (the diagnosis), not whichever
  // happened to fail last -- and the sweep between them must still have run.
  test("with TWO failing steps, the FIRST failure is the one surfaced and the sweep still ran", async () => {
    let swept = false;
    await expect(
      drainToolgenOnShutdown({
        revokeAllToolgenRegistrations: async () => {
          throw new Error("first-failure");
        },
        removeAllToolScripts: async () => {
          throw new Error("second-failure");
        },
        sweepToolgenCredentials: async () => {
          swept = true;
          return 0;
        },
        configDir: "/tmp/nimbus-config",
      }),
    ).rejects.toThrow("first-failure");
    expect(swept).toBe(true);
  });

  test("propagates a failure from the credential sweep itself, after both earlier steps completed", async () => {
    let revoked = false;
    let scriptsRemoved = false;
    await expect(
      drainToolgenOnShutdown({
        revokeAllToolgenRegistrations: async () => {
          revoked = true;
        },
        removeAllToolScripts: async () => {
          scriptsRemoved = true;
        },
        sweepToolgenCredentials: async () => {
          throw new Error("vault error");
        },
        configDir: "/tmp/nimbus-config",
      }),
    ).rejects.toThrow("vault error");
    expect(revoked).toBe(true);
    expect(scriptsRemoved).toBe(true);
  });
});

// The order itself: `gateway-main/gateway-shutdown.test.ts`. `main()` cannot run in a unit test, so what it
// hands over is read from its source.
describe("shutdown wiring", () => {
  const src = readFileSync(new URL("./gateway-main.ts", import.meta.url), "utf8");

  test("every scheduler that main starts is handed to the shutdown", () => {
    const started = [...src.matchAll(/^ {2}([\w.]+)\?\.start\(\);/gm)].map((m) => m[1] ?? "");
    expect(started.sort()).toEqual(
      ["platform.briefing.scheduler", "workflowScheduler", "iacDriftScheduler"].sort(),
    );
    const handed = /schedulers: \[([^\]]+)\]/.exec(src)?.[1]?.split(/,\s*/);
    expect(handed?.sort()).toEqual(started);
  });

  test("a stop can be asked for as soon as the socket answers", () => {
    const bound = src.indexOf("platform.ipc.setStopHandler(shutdown)");
    expect(bound).toBeGreaterThan(-1);
    expect(bound).toBeLessThan(src.indexOf("await platform.ipc.start()"));
  });
});
