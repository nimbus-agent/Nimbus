import { describe, expect, test } from "bun:test";
import {
  CLIENT,
  dispatch,
  type FixtureCtx,
  setupComputerRpcTests,
  withBrowserSeams,
} from "./testing/computer-rpc.test-helpers.ts";

const { makeCtx } = setupComputerRpcTests();

describe("computer RPC", () => {
  test("computer.approvalRespond resolves the pending envelope approval the broker broadcast", async () => {
    const ctx = makeCtx();
    const broadcasts: Array<Record<string, unknown>> = [];
    ctx.envelopeConsent.setUnicast((_c, _m, params) => {
      broadcasts.push(params as Record<string, unknown>);
      return true;
    });
    const runCtx: FixtureCtx = {
      ...ctx,
      gateDeps: {
        ...ctx.gateDeps,
        lanes: withBrowserSeams(ctx.gateDeps, { resolveBrowserPath: () => "/fake/chrome" }),
      },
    };
    const run = dispatch(
      "computer.sessionOpen",
      { lane: "browser", navigateOrigins: ["https://example.com"], scriptOrigins: [] },
      runCtx,
    );
    await Bun.sleep(1);
    const requestId = broadcasts[0]?.["requestId"] as string;
    expect(typeof requestId).toBe("string");

    const resp = await dispatch(
      "computer.approvalRespond",
      { requestId, approved: false, answerSource: "human" },
      ctx,
    );
    if (resp.kind !== "hit") throw new Error("unreachable");
    expect((resp.value as { matched: boolean }).matched).toBe(true);

    const out = await run;
    if (out.kind !== "hit") throw new Error("unreachable");
    expect((out.value as { status: string }).status).toBe("denied");
  });

  test("computer.approvalRespond reports no match for an unknown requestId on either broker", async () => {
    const out = await dispatch(
      "computer.approvalRespond",
      { requestId: "nope", approved: true },
      makeCtx(),
    );
    if (out.kind !== "hit") throw new Error("unreachable");
    expect((out.value as { matched: boolean }).matched).toBe(false);
  });

  /** Opens a session whose envelope prompt is pending for `c1`; returns its request id and the open call. */
  async function pendingEnvelope(): Promise<{
    ctx: FixtureCtx;
    requestId: string;
    run: ReturnType<typeof dispatch>;
  }> {
    const base = makeCtx();
    const sentTo: string[] = [];
    const ids: string[] = [];
    base.envelopeConsent.setUnicast((clientId, _m, params) => {
      sentTo.push(clientId);
      ids.push((params as Record<string, unknown>)["requestId"] as string);
      return true;
    });
    const ctx: FixtureCtx = {
      ...base,
      gateDeps: {
        ...base.gateDeps,
        lanes: withBrowserSeams(base.gateDeps, { resolveBrowserPath: () => "/fake/chrome" }),
      },
    };
    const run = dispatch(
      "computer.sessionOpen",
      { lane: "browser", navigateOrigins: ["https://example.com"], scriptOrigins: [] },
      ctx,
    );
    await Bun.sleep(1);
    expect(sentTo).toEqual([CLIENT]);
    return { ctx, requestId: ids[0] ?? "", run };
  }

  test("another connection's answer matches nothing over the transport; the opener still decides (I35, OR-MCU-2)", async () => {
    const { ctx, requestId, run } = await pendingEnvelope();
    const foreign = await dispatch(
      "computer.approvalRespond",
      { requestId, approved: true, answerSource: "human" },
      ctx,
      "c2",
    );
    if (foreign.kind !== "hit") throw new Error("unreachable");
    expect((foreign.value as { matched: boolean }).matched).toBe(false);
    const own = await dispatch(
      "computer.approvalRespond",
      { requestId, approved: false, answerSource: "human" },
      ctx,
    );
    if (own.kind !== "hit") throw new Error("unreachable");
    expect((own.value as { matched: boolean }).matched).toBe(true);
    const out = await run;
    if (out.kind !== "hit") throw new Error("unreachable");
    expect((out.value as { status: string }).status).toBe("denied");
  });

  test.each([["script"], ["auto"], [undefined]])(
    "approved: true with answerSource %s is a denial over the transport",
    async (answerSource) => {
      const { ctx, requestId, run } = await pendingEnvelope();
      await dispatch(
        "computer.approvalRespond",
        { requestId, approved: true, ...(answerSource === undefined ? {} : { answerSource }) },
        ctx,
      );
      const out = await run;
      if (out.kind !== "hit") throw new Error("unreachable");
      expect((out.value as { status: string }).status).toBe("denied");
    },
  );

  test("approved defaults to FALSE (denial) when the field is absent", async () => {
    const ctx = makeCtx();
    const broadcasts: Array<Record<string, unknown>> = [];
    ctx.envelopeConsent.setUnicast((_c, _m, params) => {
      broadcasts.push(params as Record<string, unknown>);
      return true;
    });
    const runCtx: FixtureCtx = {
      ...ctx,
      gateDeps: {
        ...ctx.gateDeps,
        lanes: withBrowserSeams(ctx.gateDeps, { resolveBrowserPath: () => "/fake/chrome" }),
      },
    };
    const run = dispatch(
      "computer.sessionOpen",
      { lane: "browser", navigateOrigins: ["https://example.com"], scriptOrigins: [] },
      runCtx,
    );
    await Bun.sleep(1);
    const requestId = broadcasts[0]?.["requestId"] as string;
    await dispatch("computer.approvalRespond", { requestId }, ctx);
    const out = await run;
    if (out.kind !== "hit") throw new Error("unreachable");
    expect((out.value as { status: string }).status).toBe("denied");
  });

  test("approved defaults to FALSE (denial) when the field is a non-boolean truthy value", async () => {
    const ctx = makeCtx();
    const broadcasts: Array<Record<string, unknown>> = [];
    ctx.envelopeConsent.setUnicast((_c, _m, params) => {
      broadcasts.push(params as Record<string, unknown>);
      return true;
    });
    const runCtx: FixtureCtx = {
      ...ctx,
      gateDeps: {
        ...ctx.gateDeps,
        lanes: withBrowserSeams(ctx.gateDeps, { resolveBrowserPath: () => "/fake/chrome" }),
      },
    };
    const run = dispatch(
      "computer.sessionOpen",
      { lane: "browser", navigateOrigins: ["https://example.com"], scriptOrigins: [] },
      runCtx,
    );
    await Bun.sleep(1);
    const requestId = broadcasts[0]?.["requestId"] as string;
    await dispatch("computer.approvalRespond", { requestId, approved: "yes" }, ctx);
    const out = await run;
    if (out.kind !== "hit") throw new Error("unreachable");
    expect((out.value as { status: string }).status).toBe("denied");
  });
});
