import { describe, expect, test } from "bun:test";
import {
  insertGeneratedToolRow,
  invalidParams,
  makeEnvelope,
  makeSavedEnvelope,
  setupToolgenRpcTests,
  type TestCtx,
} from "./testing/toolgen-rpc.test-helpers.ts";
import { dispatchToolgenRpc } from "./toolgen-rpc.ts";

const { makeCtx } = setupToolgenRpcTests();

/**
 * A ctx whose registry holds one HEALTHY saved tool ("t1") and whose `invokeDeps.spawn` returns a
 * fake `GeneratedToolHandle` that succeeds -- for `toolgen.invoke`'s happy-path test, which needs
 * `invokeSavedTool` to reach `succeed()` rather than refuse before ever calling `spawn`.
 */
function ctxWithFakeInvoke(): TestCtx {
  const ctx = makeCtx();
  ctx.gateDeps.registry.registerSaved({
    toolId: "t1",
    needsCredentials: false,
    artifact: {
      toolId: "t1",
      toolName: "t1",
      description: "d",
      body: "return 1;",
      approvedHosts: ["api.example.com"],
      credentialHosts: [],
      manifest: {
        id: "toolgen.t1",
        version: "0.0.0",
        permissions: { network: [], filesystem: { read: [], write: [] } },
        updateChannel: "stable",
      },
      inputSchema: { type: "object", properties: {} },
    },
  });
  return {
    ...ctx,
    invokeDeps: {
      ...ctx.invokeDeps,
      spawn: async () => ({
        describe: async () => ({
          name: "t1",
          description: "d",
          inputSchema: { type: "object", properties: {} },
        }),
        call: async () => ({ ok: true }),
        close: async () => {},
      }),
    },
  };
}

describe("toolgen RPC", () => {
  test("toolgen.list returns only the CURRENT session's live tools", async () => {
    const ctx = makeCtx();
    ctx.gateDeps.registry.register(makeEnvelope("tg_a", "s1"), async () => {});
    ctx.gateDeps.registry.register(makeEnvelope("tg_b", "s2"), async () => {});
    const out = await dispatchToolgenRpc("toolgen.list", { sessionId: "s1" }, ctx);
    if (out.kind !== "hit") throw new Error("unreachable");
    const tools = (out.value as { tools: Array<{ toolId: string }> }).tools;
    expect(tools.map((t) => t.toolId)).toEqual(["tg_a"]);
  });

  test("toolgen.list omits the body/manifest/scriptPath", async () => {
    const ctx = makeCtx();
    ctx.gateDeps.registry.register(makeEnvelope("tg_a", "s1"), async () => {});
    const out = await dispatchToolgenRpc("toolgen.list", { sessionId: "s1" }, ctx);
    if (out.kind !== "hit") throw new Error("unreachable");
    const tools = (out.value as { tools: Array<Record<string, unknown>> }).tools;
    expect(tools[0]).not.toHaveProperty("body");
    expect(tools[0]).not.toHaveProperty("manifest");
    expect(tools[0]).not.toHaveProperty("scriptPath");
  });

  test("toolgen.list without sessionId is an invalid-params error", async () => {
    await expect(dispatchToolgenRpc("toolgen.list", {}, makeCtx())).rejects.toMatchObject(
      invalidParams("sessionId"),
    );
  });

  test("an ephemeral entry reports saved:false, needsCredentials:false, disabledReason:null", async () => {
    const ctx = makeCtx();
    ctx.gateDeps.registry.register(makeEnvelope("tg_a", "s1"), async () => {});
    const out = await dispatchToolgenRpc("toolgen.list", { sessionId: "s1" }, ctx);
    if (out.kind !== "hit") throw new Error("unreachable");
    const tools = (out.value as { tools: Array<Record<string, unknown>> }).tools;
    expect(tools[0]).toMatchObject({
      saved: false,
      needsCredentials: false,
      disabledReason: null,
    });
  });

  test("toolgen.list includes saved tools regardless of the caller's sessionId", async () => {
    const ctx = makeCtx();
    ctx.gateDeps.registry.registerSaved(makeSavedEnvelope("tg_saved"));
    insertGeneratedToolRow(ctx.gateDeps.db, "tg_saved");
    // A caller whose session neither created nor saved this tool still sees it -- a saved tool is
    // visible from EVERY session (spec § 7.2), unlike the ephemeral half of the listing.
    const out = await dispatchToolgenRpc("toolgen.list", { sessionId: "some-other-session" }, ctx);
    if (out.kind !== "hit") throw new Error("unreachable");
    const tools = (out.value as { tools: Array<Record<string, unknown>> }).tools;
    const entry = tools.find((t) => t["toolId"] === "tg_saved");
    expect(entry).toMatchObject({ saved: true, disabledReason: null });
  });

  test("toolgen.list surfaces a DISABLED saved tool's reason even though it failed verification and is absent from the registry", async () => {
    const ctx = makeCtx();
    // Deliberately NOT `registerSaved` -- mirrors a tool that failed verification at boot and was
    // therefore skipped by `loadSavedToolsIntoRegistry` (absent from the registry entirely), yet
    // its `generated_tool` row still exists and still carries a `disabledReason`.
    insertGeneratedToolRow(ctx.gateDeps.db, "tg_broken", { disabledReason: "signature_mismatch" });
    const out = await dispatchToolgenRpc("toolgen.list", { sessionId: "s1" }, ctx);
    if (out.kind !== "hit") throw new Error("unreachable");
    const tools = (out.value as { tools: Array<Record<string, unknown>> }).tools;
    const entry = tools.find((t) => t["toolId"] === "tg_broken");
    expect(entry).toMatchObject({ saved: true, disabledReason: "signature_mismatch" });
  });

  test("toolgen.list reports needsCredentials for a healthy saved tool with a credentialed host", async () => {
    const ctx = makeCtx();
    ctx.gateDeps.registry.registerSaved(
      makeSavedEnvelope("tg_cred", { credentialHosts: ["api.example.com"] }),
    );
    insertGeneratedToolRow(ctx.gateDeps.db, "tg_cred");
    const out = await dispatchToolgenRpc("toolgen.list", { sessionId: "s1" }, ctx);
    if (out.kind !== "hit") throw new Error("unreachable");
    const tools = (out.value as { tools: Array<Record<string, unknown>> }).tools;
    const entry = tools.find((t) => t["toolId"] === "tg_cred");
    expect(entry).toMatchObject({ saved: true, needsCredentials: true });
  });

  // Task 10 carried-forward item 5: `ToolgenRegistry.forSession` can return an ephemeral AND a
  // saved entry sharing a `toolId`, and `toolgen.list`'s union now surfaces both rather than one
  // silently shadowing the other.
  //
  // This comment previously argued the state was near-impossible in production BECAUSE
  // `saveGeneratedTool` never called `registry.registerSaved()` -- only the once-at-boot
  // `loadSavedToolsIntoRegistry` did. That reasoning is DEAD: the save gate registers the tool
  // synchronously now (`toolgen-save-gate.ts`'s `registerSavedNow`), without which a tool saved by
  // the running gateway stayed un-invocable until the next restart. So `nimbus tool create` then
  // `nimbus tool save` in one session produces this exact state ROUTINELY, not by UUID collision.
  //
  // The BEHAVIOUR is unchanged and still benign: both entries are built from the same artifact at
  // save time, so the two rows describe the same bytes -- the ephemeral one flagged `saved: false`
  // and the saved one `saved: true`, which is an honest report of a tool that is both running now
  // and persisted for later. The union is what keeps that visible; collapsing the two would hide
  // one of the halves rather than reconcile them. This test pins that union.
  test("a toolId live as BOTH an ephemeral tool and an already-saved tool produces two list entries (the routine post-save state)", async () => {
    const ctx = makeCtx();
    ctx.gateDeps.registry.register(makeEnvelope("dup", "s1"), async () => {});
    ctx.gateDeps.registry.registerSaved(makeSavedEnvelope("dup"));
    insertGeneratedToolRow(ctx.gateDeps.db, "dup");
    const out = await dispatchToolgenRpc("toolgen.list", { sessionId: "s1" }, ctx);
    if (out.kind !== "hit") throw new Error("unreachable");
    const tools = (out.value as { tools: Array<Record<string, unknown>> }).tools;
    expect(tools.filter((t) => t["toolId"] === "dup")).toHaveLength(2);
  });
});

describe("toolgen.invoke", () => {
  test("toolgen.invoke resolves through the HANDLERS map", async () => {
    const out = await dispatchToolgenRpc(
      "toolgen.invoke",
      { toolId: "t1", input: { q: "x" } },
      ctxWithFakeInvoke(),
    );
    // `dispatchToolgenRpc` returns an `RpcMissOrHit`, not the outcome bare -- unwrap `.value`
    // exactly as every other handler test in this file does (see `toolgen.list`'s tests above).
    if (out.kind !== "hit") throw new Error("unreachable");
    expect(out.value).toMatchObject({ status: "executed" });
  });

  test("toolgen.invoke requires a string toolId", async () => {
    await expect(
      dispatchToolgenRpc("toolgen.invoke", { toolId: 42 }, ctxWithFakeInvoke()),
    ).rejects.toMatchObject(invalidParams("toolId"));
  });

  /**
   * `ctxWithFakeInvoke`, with the fake tool recording every spawn and every input it is called
   * with — so "refused before the tool is spawned" is asserted on the spawn itself, not inferred
   * from `call` never running.
   */
  function ctxRecordingInput(): { ctx: TestCtx; inputs: unknown[]; spawned: string[] } {
    const base = ctxWithFakeInvoke();
    const inputs: unknown[] = [];
    const spawned: string[] = [];
    return {
      inputs,
      spawned,
      ctx: {
        ...base,
        invokeDeps: {
          ...base.invokeDeps,
          spawn: async (toolId: string) => {
            spawned.push(toolId);
            return {
              describe: async () => ({
                name: "t1",
                description: "d",
                inputSchema: { type: "object", properties: {} },
              }),
              call: async (input: unknown) => {
                inputs.push(input);
                return { ok: true };
              },
              close: async () => {},
            };
          },
        },
      },
    };
  }

  test("an omitted input is invoked as the empty object", async () => {
    const { ctx, inputs, spawned } = ctxRecordingInput();
    const out = await dispatchToolgenRpc("toolgen.invoke", { toolId: "t1" }, ctx);
    if (out.kind !== "hit") throw new Error("unreachable");
    expect(out.value).toMatchObject({ status: "executed" });
    expect(spawned).toEqual(["t1"]);
    expect(inputs).toEqual([{}]);
  });

  test("an input that is not a JSON object is refused before the tool is spawned", async () => {
    for (const input of ["q=x", 7, [1, 2], null]) {
      const { ctx, inputs, spawned } = ctxRecordingInput();
      await expect(
        dispatchToolgenRpc("toolgen.invoke", { toolId: "t1", input }, ctx),
      ).rejects.toMatchObject({ rpcCode: -32602, message: "input must be a JSON object" });
      expect(spawned).toEqual([]);
      expect(inputs).toEqual([]);
    }
  });

  test("a non-record params is an invalid-params error naming toolId", async () => {
    const { ctx, inputs, spawned } = ctxRecordingInput();
    const err: unknown = await dispatchToolgenRpc("toolgen.invoke", null, ctx).then(
      () => new Error("resolved"),
      (e: unknown) => e,
    );
    expect(err).toMatchObject({
      rpcCode: -32602,
      message: "ERR_INVALID_PARAMS: toolId (non-empty string) required",
    });
    expect(spawned).toEqual([]);
    expect(inputs).toEqual([]);
  });
});

describe("toolgen.list — an UNHEALTHY saved row is displayed from its cached artifact column", () => {
  /** The row helper's default canonical artifact, with the credential hosts a test needs. */
  function artifactJsonWith(toolId: string, credentialHosts: string[]): string {
    return JSON.stringify({
      toolId,
      toolName: `generated_${toolId}`,
      description: "a saved tool",
      body: "return 1;",
      approvedHosts: ["api.example.com"],
      credentialHosts,
      inputSchema: { type: "object", properties: {} },
      manifest: {
        id: `toolgen.${toolId}`,
        version: "0.0.0",
        updateChannel: "stable",
        network: [],
        filesystemWrite: [],
      },
    });
  }

  async function listedSaved(ctx: TestCtx, toolId: string): Promise<Record<string, unknown>> {
    const out = await dispatchToolgenRpc("toolgen.list", { sessionId: "s1" }, ctx);
    if (out.kind !== "hit") throw new Error("unreachable");
    const entry = (out.value as { tools: Array<Record<string, unknown>> }).tools.find(
      (t) => t["toolId"] === toolId,
    );
    if (entry === undefined) throw new Error(`${toolId} not listed`);
    return entry;
  }

  test("a cached artifact with credential hosts reports needsCredentials, with its reason", async () => {
    const ctx = makeCtx();
    insertGeneratedToolRow(ctx.gateDeps.db, "tg_cred", {
      artifactJson: artifactJsonWith("tg_cred", ["api.example.com"]),
      disabledReason: "pubkey_rotated",
    });
    expect(await listedSaved(ctx, "tg_cred")).toMatchObject({
      saved: true,
      approvedHosts: ["api.example.com"],
      credentialHosts: ["api.example.com"],
      needsCredentials: true,
      disabledReason: "pubkey_rotated",
    });
  });

  test("a cached artifact that does not even parse shows EMPTY host lists rather than throwing", async () => {
    const ctx = makeCtx();
    insertGeneratedToolRow(ctx.gateDeps.db, "tg_garbled", {
      artifactJson: "{ this is not an artifact",
      disabledReason: "schema_invalid",
    });
    // A healthy neighbour is still listed: one broken row must not take the listing down.
    insertGeneratedToolRow(ctx.gateDeps.db, "tg_fine");
    expect(await listedSaved(ctx, "tg_garbled")).toMatchObject({
      toolName: "generated_tg_garbled",
      approvedHosts: [],
      credentialHosts: [],
      needsCredentials: false,
      disabledReason: "schema_invalid",
    });
    expect(await listedSaved(ctx, "tg_fine")).toMatchObject({ toolId: "tg_fine", saved: true });
  });
});
