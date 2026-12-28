import { describe, expect, test } from "bun:test";
import { createWorkflowCancelHandler, workflowRegistryKey } from "../workflow-cancel.ts";
import type { WorkflowRunContext } from "../workflow-invoke.ts";
import { dispatchWorkflowRunRpc } from "./inline-handlers.ts";
import { RpcMethodError } from "./rpc-error.ts";
import {
  makeCtx,
  makeSession,
  setupInlineHandlersTests,
} from "./testing/inline-handlers.test-helpers.ts";

const { makeIndex } = setupInlineHandlersTests();

describe("dispatchWorkflowRunRpc", () => {
  test("no localIndex -> -32603", async () => {
    const ctx = makeCtx();
    const { session } = makeSession();
    await expect(dispatchWorkflowRunRpc(ctx, "client-1", session, { name: "wf" })).rejects.toThrow(
      /Local index is not available/,
    );
  });

  test("no workflow handler -> -32603", async () => {
    const ctx = makeCtx({ localIndex: makeIndex() });
    const { session } = makeSession();
    await expect(dispatchWorkflowRunRpc(ctx, "client-1", session, { name: "wf" })).rejects.toThrow(
      /Workflow runner is not configured/,
    );
  });

  test("missing name -> -32602", async () => {
    const handler = async (): Promise<unknown> => ({});
    const ctx = makeCtx({ localIndex: makeIndex(), workflowRunHandler: handler });
    const { session } = makeSession();
    await expect(dispatchWorkflowRunRpc(ctx, "c", session, {})).rejects.toThrow(
      /Missing or invalid name/,
    );
  });

  test("paramsOverride: non-object -> -32602", async () => {
    const handler = async (): Promise<unknown> => ({});
    const ctx = makeCtx({ localIndex: makeIndex(), workflowRunHandler: handler });
    const { session } = makeSession();
    await expect(
      dispatchWorkflowRunRpc(ctx, "c", session, { name: "wf", paramsOverride: [] }),
    ).rejects.toThrow(/paramsOverride must be an object/);
  });

  test("happy path invokes handler with parsed context", async () => {
    let captured: Record<string, unknown> | undefined;
    const handler = async (payload: unknown): Promise<unknown> => {
      captured = payload as Record<string, unknown>;
      return { runId: "r1" };
    };
    const ctx = makeCtx({ localIndex: makeIndex(), workflowRunHandler: handler });
    const { session } = makeSession();
    const r = (await dispatchWorkflowRunRpc(ctx, "c", session, {
      name: "wf",
      triggeredBy: "user",
      dryRun: true,
      stream: true,
      sessionId: "s1",
      agent: "devops",
      paramsOverride: { step1: { foo: "bar" } },
    })) as { runId: string };
    expect(r.runId).toBe("r1");
    expect(captured?.["workflowName"]).toBe("wf");
    expect(captured?.["triggeredBy"]).toBe("user");
    expect(captured?.["dryRun"]).toBe(true);
    expect(captured?.["stream"]).toBe(true);
    expect(captured?.["sessionId"]).toBe("s1");
    expect(captured?.["agent"]).toBe("devops");
    expect(captured?.["paramsOverride"]).toEqual({ step1: { foo: "bar" } });
  });

  test("paramsOverride: null is treated as undefined (no throw)", async () => {
    const handler = async (): Promise<unknown> => ({ ok: true });
    const ctx = makeCtx({ localIndex: makeIndex(), workflowRunHandler: handler });
    const { session } = makeSession();
    const r = await dispatchWorkflowRunRpc(ctx, "c", session, {
      name: "wf",
      paramsOverride: null,
    });
    expect(r).toBeDefined();
  });

  test("workflow chunks carry the supplied streamId", async () => {
    let captured: WorkflowRunContext | undefined;
    const ctx = makeCtx({
      localIndex: makeIndex(),
      workflowRunHandler: async (c: unknown) => {
        captured = c as WorkflowRunContext;
        return { runId: "r1", status: "done", dryRun: false, stepResults: [] };
      },
      clientKind: "cli", // the owner's tokens pass as they come (a non-owner's are held, I67 F-1)
    });
    const { session, notifications } = makeSession();
    await dispatchWorkflowRunRpc(ctx, "client-1", session, {
      name: "nightly",
      stream: true,
      streamId: "wf-sid-1",
    });
    captured?.sendChunk("step output");
    expect(notifications[0]).toEqual({
      jsonrpc: "2.0",
      method: "agent.chunk",
      params: { streamId: "wf-sid-1", text: "step output" },
    });
  });

  test("registers the run under a per-client key and unregisters when it finishes", async () => {
    let seenDuringRun = false;
    let captured: WorkflowRunContext | undefined;
    const key = workflowRegistryKey("client-1", "wf-sid-2");
    const ctx = makeCtx({
      localIndex: makeIndex(),
      workflowRunHandler: async (c: unknown) => {
        captured = c as WorkflowRunContext;
        seenDuringRun = ctx.streamRegistry.has(key);
        return { runId: "r1", status: "done", dryRun: false, stepResults: [] };
      },
    });
    const { session } = makeSession();

    await dispatchWorkflowRunRpc(ctx, "client-1", session, {
      name: "nightly",
      streamId: "wf-sid-2",
    });

    expect(seenDuringRun).toBe(true);
    expect(captured?.signal).toBeDefined();
    expect(ctx.streamRegistry.has(key)).toBe(false);
    // The bare id is never a registry key.
    expect(ctx.streamRegistry.has("wf-sid-2")).toBe(false);
  });

  test("two clients may use the same streamId without colliding", async () => {
    const release: Array<() => void> = [];
    const ctx = makeCtx({
      localIndex: makeIndex(),
      workflowRunHandler: async () =>
        await new Promise((resolve) => {
          release.push(() =>
            resolve({ runId: "r", status: "done", dryRun: false, stepResults: [] }),
          );
        }),
    });
    const { session } = makeSession();

    const a = dispatchWorkflowRunRpc(ctx, "client-a", session, { name: "n", streamId: "same" });
    const b = dispatchWorkflowRunRpc(ctx, "client-b", session, { name: "n", streamId: "same" });

    expect(ctx.streamRegistry.has(workflowRegistryKey("client-a", "same"))).toBe(true);
    expect(ctx.streamRegistry.has(workflowRegistryKey("client-b", "same"))).toBe(true);

    for (const r of release) r();
    await Promise.all([a, b]);
    expect(ctx.streamRegistry.size()).toBe(0);
  });

  test("the same client reusing a live streamId is rejected", async () => {
    const ctx = makeCtx({
      localIndex: makeIndex(),
      workflowRunHandler: async () => await new Promise(() => {}),
    });
    const { session } = makeSession();

    void dispatchWorkflowRunRpc(ctx, "client-1", session, { name: "n", streamId: "dupe" });

    await expect(
      dispatchWorkflowRunRpc(ctx, "client-1", session, { name: "n", streamId: "dupe" }),
    ).rejects.toThrow(RpcMethodError);
  });

  test("unregisters even when the run throws", async () => {
    const ctx = makeCtx({
      localIndex: makeIndex(),
      workflowRunHandler: async () => {
        throw new Error("boom");
      },
    });
    const { session } = makeSession();

    await expect(
      dispatchWorkflowRunRpc(ctx, "client-1", session, { name: "n", streamId: "wf-sid-3" }),
    ).rejects.toThrow("boom");
    expect(ctx.streamRegistry.has(workflowRegistryKey("client-1", "wf-sid-3"))).toBe(false);
  });

  test("a run without a streamId registers nothing", async () => {
    const ctx = makeCtx({
      localIndex: makeIndex(),
      workflowRunHandler: async () => ({ runId: "r1", dryRun: false, stepResults: [] }),
    });
    const { session } = makeSession();
    await dispatchWorkflowRunRpc(ctx, "client-1", session, { name: "nightly" });
    expect(ctx.streamRegistry.size()).toBe(0);
  });

  test("rejects a streamId containing the registry's separator byte", async () => {
    const handler = async (): Promise<unknown> => ({ runId: "r1", dryRun: false, stepResults: [] });
    const ctx = makeCtx({ localIndex: makeIndex(), workflowRunHandler: handler });
    const { session } = makeSession();
    await expect(
      dispatchWorkflowRunRpc(ctx, "client-1", session, { name: "n", streamId: "bad\u0000id" }),
    ).rejects.toThrow(RpcMethodError);
    expect(ctx.streamRegistry.size()).toBe(0);
  });

  // Reproduces the sequence: cancel a live run (registry.cancel deletes the
  // entry immediately, but the run itself keeps executing until its next
  // step boundary), reuse the same streamId while the cancelled run is still
  // winding down, then let the first run's `finally` fire. A plain
  // `unregister` there would delete the SECOND run's live entry, leaving it
  // silently uncancellable forever.
  test("cancel-then-reuse: a stale finally does not evict the successor's live entry", async () => {
    const releases: Array<() => void> = [];
    const ctx = makeCtx({
      localIndex: makeIndex(),
      workflowRunHandler: async () =>
        await new Promise((resolve) => {
          releases.push(() =>
            resolve({ runId: "r", status: "cancelled", dryRun: false, stepResults: [] }),
          );
        }),
    });
    const { session } = makeSession();
    const key = workflowRegistryKey("client-1", "x");
    const cancelHandler = createWorkflowCancelHandler(ctx.streamRegistry);

    // First run registers under `key`.
    const first = dispatchWorkflowRunRpc(ctx, "client-1", session, { name: "n", streamId: "x" });
    expect(ctx.streamRegistry.has(key)).toBe(true);

    // Cancel it: the entry is deleted immediately, even though the run
    // itself (the unresolved promise above) is still winding down.
    expect(cancelHandler("client-1", { streamId: "x" })).toEqual({ cancelled: true });
    expect(ctx.streamRegistry.has(key)).toBe(false);

    // Reuse the same id: the duplicate-check sees nothing live, so it
    // registers a NEW controller under the same key.
    const second = dispatchWorkflowRunRpc(ctx, "client-1", session, { name: "n", streamId: "x" });
    expect(ctx.streamRegistry.has(key)).toBe(true);

    // Let the FIRST run reach its boundary now. Its `finally` must not evict
    // the second run's live entry.
    releases[0]?.();
    await first;
    expect(ctx.streamRegistry.has(key)).toBe(true);

    // The second run must still be cancellable.
    expect(cancelHandler("client-1", { streamId: "x" })).toEqual({ cancelled: true });

    releases[1]?.();
    await second;
    expect(ctx.streamRegistry.has(key)).toBe(false);
  });

  // workflow.run's streamId parse (parseOptionalString) trims. If
  // workflow.cancel's parse didn't agree, a run registered with surrounding
  // whitespace could never be cancelled: it would register under the
  // trimmed key but look up under the untrimmed one and silently answer
  // `{ cancelled: false }` forever.
  test("a streamId with surrounding whitespace can be registered and then cancelled", async () => {
    const ctx = makeCtx({
      localIndex: makeIndex(),
      workflowRunHandler: async () => await new Promise(() => {}),
    });
    const { session } = makeSession();
    const key = workflowRegistryKey("client-1", "abc");

    void dispatchWorkflowRunRpc(ctx, "client-1", session, { name: "n", streamId: "  abc  " });
    expect(ctx.streamRegistry.has(key)).toBe(true);

    const cancelHandler = createWorkflowCancelHandler(ctx.streamRegistry);
    expect(cancelHandler("client-1", { streamId: "  abc  " })).toEqual({ cancelled: true });
    expect(ctx.streamRegistry.has(key)).toBe(false);
  });
});
