import { afterEach, describe, expect, test } from "bun:test";
import { PanicLatch } from "../panic/panic-latch.ts";
import { generateBoxKeypair } from "./lan-crypto.ts";
import { LanServer } from "./lan-server.ts";
import { fakePairing } from "./testing/pairing-fakes.ts";

let server: LanServer | undefined;

function makeServer(panicLatch?: PanicLatch): LanServer {
  return new LanServer({
    bind: "127.0.0.1",
    port: 0,
    hostKeypair: generateBoxKeypair(),
    onMessage: async () => ({}),
    isKnownPeer: () => null,
    rateLimit: { checkAllowed: () => true, recordFailure: () => {}, recordSuccess: () => {} },
    pairing: fakePairing(),
    registerPeer: () => "peer-id",
    ...(panicLatch === undefined ? {} : { panicLatch }),
  });
}

describe("LanServer under the panic latch", () => {
  afterEach(async () => {
    await server?.stop();
    server = undefined;
  });

  test("a tripped latch refuses start() with panic_latched and binds nothing", async () => {
    const latch = new PanicLatch();
    latch.trip();
    server = makeServer(latch);
    await expect(server.start()).rejects.toThrow("panic_latched");
    expect(server.listenAddr()).toBeUndefined();
  });

  test("after stop(), a latch tripped while running refuses the restart", async () => {
    const latch = new PanicLatch();
    server = makeServer(latch);
    await server.start();
    expect(server.listenAddr()).toBeDefined();
    latch.trip();
    await server.stop();
    await expect(server.start()).rejects.toThrow("panic_latched");
    expect(server.listenAddr()).toBeUndefined();
  });

  test("an untripped latch, or none, starts as before", async () => {
    server = makeServer(new PanicLatch());
    await server.start();
    expect(server.listenAddr()).toBeDefined();
    await server.stop();
    server = makeServer();
    await server.start();
    expect(server.listenAddr()).toBeDefined();
  });
});
