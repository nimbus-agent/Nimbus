import { afterEach, describe, expect, test } from "bun:test";
import { bindOutboundPanicLatch, sendFederatedOverWire } from "../../ipc/lan-client.ts";
import { generateBoxKeypair } from "../../ipc/lan-crypto.ts";
import { createGatewayPanicLatch } from "./panic-latch-boot.ts";

let unbind: (() => void) | undefined;
afterEach(() => {
  // Undo only this test's binding (a no-op if something else has rebound since).
  unbind?.();
  unbind = undefined;
});

describe("createGatewayPanicLatch", () => {
  test("returns an untripped latch", () => {
    const latch = createGatewayPanicLatch();
    unbind = bindOutboundPanicLatch(latch); // the same binding, now with an unbind to hand
    expect(latch.tripped).toBe(false);
  });

  test("binds the same latch to the outbound LAN client: tripping it refuses outbound calls", async () => {
    const latch = createGatewayPanicLatch();
    unbind = bindOutboundPanicLatch(latch);
    latch.trip();
    await expect(
      sendFederatedOverWire({
        host: "127.0.0.1",
        port: 1,
        selfKp: generateBoxKeypair(),
        peerPubkey: generateBoxKeypair().publicKey,
        method: "federation.ping",
        params: {},
        answerTimeoutMs: 5000,
        link: { known: 2 },
      }),
    ).rejects.toThrow("panic_latched");
  });
});
