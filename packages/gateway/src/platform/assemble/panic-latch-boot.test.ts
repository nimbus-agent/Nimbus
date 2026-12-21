import { afterEach, describe, expect, test } from "bun:test";
import { bindOutboundPanicLatch, sendFederatedOverWire } from "../../ipc/lan-client.ts";
import { generateBoxKeypair } from "../../ipc/lan-crypto.ts";
import { PanicLatch } from "../../panic/panic-latch.ts";
import { createGatewayPanicLatch } from "./panic-latch-boot.ts";

afterEach(() => {
  // Leave the process-wide outbound binding unlatched for whatever test runs next.
  bindOutboundPanicLatch(new PanicLatch())();
});

describe("createGatewayPanicLatch", () => {
  test("returns an untripped latch", () => {
    expect(createGatewayPanicLatch().tripped).toBe(false);
  });

  test("binds the same latch to the outbound LAN client: tripping it refuses outbound calls", async () => {
    const latch = createGatewayPanicLatch();
    latch.trip();
    await expect(
      sendFederatedOverWire({
        host: "127.0.0.1",
        port: 1,
        selfKp: generateBoxKeypair(),
        peerPubkey: generateBoxKeypair().publicKey,
        method: "federation.ping",
        params: {},
        timeoutMs: 500,
        link: { known: 2 },
      }),
    ).rejects.toThrow("panic_latched");
  });
});
