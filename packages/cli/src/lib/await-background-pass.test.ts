import { describe, expect, it } from "bun:test";
import type { IPCClient } from "../ipc-client/index.ts";
import { awaitBackgroundPass } from "./await-background-pass.ts";

/** A client whose notifications the test raises by hand, and which records what is still listened to. */
function fake(call: () => Promise<unknown> = async () => ({ jobId: "j1" })) {
  const listening = new Map<string, (params: unknown) => void>();
  let closed: ((err: Error) => void) | undefined;
  const client = {
    onNotification: (method: string, handler: (params: unknown) => void) => {
      listening.set(method, handler);
    },
    offNotification: (method: string) => {
      listening.delete(method);
    },
    onClose: (handler: (err: Error) => void) => {
      closed = handler;
    },
    offClose: () => {
      closed = undefined;
    },
    call,
  };
  return {
    client: client as unknown as IPCClient,
    listening,
    raise: (method: string, params: unknown) => listening.get(method)?.(params),
    close: (err: Error) => closed?.(err),
    closeHandler: () => closed,
  };
}

describe("awaitBackgroundPass", () => {
  it("resolves with the done notification and stops listening", async () => {
    const f = fake();
    const pass = awaitBackgroundPass<{ scanned: number }>(f.client, "x", "x.refresh");
    f.raise("x.passDone", { scanned: 3 });
    expect(await pass).toEqual({ scanned: 3 });
    expect(f.listening.size).toBe(0);
    expect(f.closeHandler()).toBeUndefined();
  });

  it("rejects with the error notification's message", async () => {
    const f = fake();
    const pass = awaitBackgroundPass(f.client, "x", "x.refresh");
    f.raise("x.passError", { message: "boom" });
    await expect(pass).rejects.toThrow("boom");
    expect(f.listening.size).toBe(0);
  });

  it("rejects when the gateway connection closes during the pass", async () => {
    const f = fake();
    const pass = awaitBackgroundPass(f.client, "x", "x.refresh");
    f.close(new Error("gone"));
    await expect(pass).rejects.toThrow("gateway connection closed during the pass: gone");
  });

  it.each([new Error("refused"), "refused"])("rejects when the call fails with %p", async (why) => {
    const f = fake(() => Promise.reject(why));
    await expect(awaitBackgroundPass(f.client, "x", "x.refresh")).rejects.toThrow("refused");
  });

  it("relays progress and ends it once, however the pass settles", async () => {
    const f = fake();
    const seen: unknown[] = [];
    let ended = 0;
    const pass = awaitBackgroundPass(f.client, "x", "x.refresh", {
      onProgress: (p) => seen.push(p),
      onSettled: () => {
        ended += 1;
      },
    });
    f.raise("x.passProgress", { done: 1 });
    f.raise("x.passDone", {});
    await pass;
    expect(seen).toEqual([{ done: 1 }]);
    expect(ended).toBe(1);
    expect(f.listening.has("x.passProgress")).toBe(false);
  });
});
