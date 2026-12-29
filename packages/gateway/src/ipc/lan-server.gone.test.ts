import { describe, expect, test } from "bun:test";
import { setupLanServerV2Tests } from "./testing/lan-server.v2.test-helpers.ts";
import { connectV2, readV2Reply, sendV2Request } from "./testing/lan-v2.test-helpers.ts";

/**
 * Whoever answers a colleague's request may ask a person first. The request's signal tells them that the
 * colleague hung up, so that nobody is asked, and nothing is run, for somebody who is not there any more.
 */
const { start } = setupLanServerV2Tests();

/** Resolves when `signal` fires; `false` when it has not within `ms`. */
function fires(signal: AbortSignal, ms = 3000): Promise<boolean> {
  if (signal.aborted) return Promise.resolve(true);
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve(false), ms);
    signal.addEventListener("abort", () => {
      clearTimeout(timer);
      resolve(true);
    });
  });
}

describe("LanServer - a request's `gone` signal", () => {
  test("fires when the asker hangs up while the answer is being made", async () => {
    const asked = Promise.withResolvers<AbortSignal>();
    const h = await start({
      onMessage: async (_method, _params, _peer, gone) => {
        asked.resolve(gone);
        await fires(gone);
        return { late: true };
      },
    });
    const x = await connectV2(h.port, h.client, h.host.publicKey);
    sendV2Request(x, { id: 1, method: "federation.preflight", params: {} });
    const gone = await asked.promise;
    expect(gone.aborted).toBe(false);
    x.conn.close();
    expect(await fires(gone)).toBe(true);
  });

  test("has not fired while the asker is still there, not even after an answer", async () => {
    const signals: AbortSignal[] = [];
    const h = await start({
      onMessage: async (_method, _params, _peer, gone) => {
        signals.push(gone);
        return { ok: true };
      },
    });
    const x = await connectV2(h.port, h.client, h.host.publicKey);
    sendV2Request(x, { id: 1, method: "federation.preflight", params: {} });
    await readV2Reply(x);
    sendV2Request(x, { id: 2, method: "federation.preflight", params: {} });
    await readV2Reply(x);
    expect(signals.map((s) => s.aborted)).toEqual([false, false]);
    x.conn.close();
    expect(await fires(signals[1] as AbortSignal)).toBe(true);
  });

  test("a request still waiting its turn when the asker hangs up is never started", async () => {
    const started: string[] = [];
    const finishFirst = Promise.withResolvers<void>();
    const asked = Promise.withResolvers<AbortSignal>();
    const h = await start({
      onMessage: async (method, _params, _peer, gone) => {
        started.push(method);
        asked.resolve(gone);
        await finishFirst.promise;
        return {};
      },
    });
    const x = await connectV2(h.port, h.client, h.host.publicKey);
    sendV2Request(x, { id: 1, method: "federation.preflight", params: {} });
    sendV2Request(x, { id: 2, method: "federation.invoke", params: {} });
    const gone = await asked.promise;
    await Bun.sleep(100); // the second request is in the buffer by now
    x.conn.close();
    expect(await fires(gone)).toBe(true);
    finishFirst.resolve();
    await Bun.sleep(100);
    expect(started).toEqual(["federation.preflight"]);
  });

  test("stopping the listener, as a panic does, fires it for every open request", async () => {
    const asked = Promise.withResolvers<AbortSignal>();
    const h = await start({
      onMessage: async (_method, _params, _peer, gone) => {
        asked.resolve(gone);
        await fires(gone);
        return {};
      },
    });
    const x = await connectV2(h.port, h.client, h.host.publicKey);
    sendV2Request(x, { id: 1, method: "federation.preflight", params: {} });
    const gone = await asked.promise;
    await h.server.stop();
    expect(await fires(gone)).toBe(true);
    x.conn.close();
  });
});
