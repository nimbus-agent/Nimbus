import { describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { type NetSocketLike, startForwardHost } from "./net-forward-host.ts";
import {
  FakeRemote,
  type Harness,
  openClient,
  relay,
  SLOW,
  setupStartForwardHost,
  type TestClient,
  tcpHeader,
  waitFor,
} from "./testing/net-forward-host.test-helpers.ts";

// This code runs only on Linux, so the real-socket tests do too.
describe.skipIf(process.platform !== "linux")("startForwardHost", () => {
  const suite = setupStartForwardHost();
  const { start } = suite;

  test(
    "half-close from the child relays: the host still answers, then both close",
    async () => {
      const h = start();
      const { c, remote } = await relay(h);
      c.socket.write("request");
      await waitFor("the request", () => remote.text() === "request");
      c.socket.shutdown();
      await waitFor("FIN at the host", () => remote.finCount === 1);
      expect(remote.closeCount).toBe(0);
      remote.push("response");
      await waitFor("the response", () => c.bytes().toString() === "response");
      expect(c.isClosed()).toBe(false);
      remote.handlers?.end();
      await waitFor("the child's close", () => c.sawEnd() || c.isClosed());
      await waitFor("the remote closed", () => remote.closeCount > 0);
      expect(h.closed).toHaveLength(1);
    },
    SLOW,
  );

  test(
    "half-close from the host relays: the child can still send, then both close",
    async () => {
      const h = start();
      const { c, remote } = await relay(h);
      remote.handlers?.end();
      await waitFor("FIN at the child", c.sawEnd);
      expect(remote.closeCount).toBe(0);
      c.socket.write("late");
      await waitFor("late bytes at the host", () => remote.text() === "late");
      c.socket.shutdown();
      await waitFor("the remote closed", () => remote.closeCount > 0);
      expect(remote.finCount).toBe(1);
      expect(h.closed).toHaveLength(1);
    },
    SLOW,
  );

  test(
    "a FIN waits for what is queued, so a half-close loses no bytes",
    async () => {
      const h = start();
      const { c, remote } = await relay(h);
      remote.accept = 2;
      c.socket.write("abcdef");
      await waitFor("the first bytes", () => remote.byteCount() === 2);
      c.socket.shutdown();
      await Bun.sleep(20);
      expect(remote.finCount).toBe(0);
      remote.accept = Number.POSITIVE_INFINITY;
      remote.handlers?.drain();
      expect(remote.text()).toBe("abcdef");
      await waitFor("the FIN", () => remote.finCount === 1);
    },
    SLOW,
  );

  test(
    "the child closing outright still delivers what it sent, then FIN and close",
    async () => {
      const h = start();
      const { c, remote } = await relay(h);
      remote.accept = 2;
      c.socket.write("abcdef");
      await waitFor("the first bytes", () => remote.byteCount() === 2);
      c.socket.terminate();
      await waitFor("the child's close", c.isClosed);
      await Bun.sleep(20);
      expect(remote.closeCount).toBe(0);
      remote.accept = Number.POSITIVE_INFINITY;
      remote.handlers?.drain();
      expect(remote.text()).toBe("abcdef");
      expect(remote.finCount).toBe(1);
      await waitFor("the remote closed", () => remote.closeCount > 0);
      expect(h.closed[0]?.stats.bytesToHost).toBe(6);
    },
    SLOW,
  );

  test(
    "the remote closing delivers what it sent, then closes the child",
    async () => {
      const h = start();
      const { c, remote } = await relay(h);
      remote.push("last words");
      remote.handlers?.close();
      await waitFor("the close", c.isClosed);
      expect(c.bytes().toString()).toBe("last words");
      expect(h.closed).toHaveLength(1);
    },
    SLOW,
  );

  test(
    "a write that fails outright closes both sides",
    async () => {
      const h = start();
      const { c, remote } = await relay(h);
      remote.writeResult = -1;
      c.socket.write("x");
      await waitFor("the close", c.isClosed);
      expect(remote.closeCount).toBeGreaterThan(0);
      expect(h.closed).toHaveLength(1);
    },
    SLOW,
  );

  test(
    "a slow child: the relay pauses the host rather than buffering past 1 MiB",
    async () => {
      const h = start();
      const { c, remote } = await relay(h);
      c.socket.pause();
      await Bun.sleep(5);
      const chunk = new Uint8Array(64 * 1024).map((_, i) => i % 251);
      let pushed = 0;
      while (remote.pauseCount === 0 && pushed < 64 * 1024 * 1024) {
        remote.push(chunk);
        pushed += chunk.length;
      }
      expect(remote.pauseCount).toBe(1);
      // 1 MiB queued, one chunk over it, and what the kernel took for a stopped reader.
      expect(pushed).toBeLessThan(4 * 1024 * 1024);
      expect(remote.resumeCount).toBe(0);
      c.socket.resume();
      await waitFor("every byte at the child", () => c.bytes().length === pushed);
      await waitFor("the host resumed", () => remote.resumeCount === 1);
      const out = c.bytes();
      for (let i = 0; i < pushed; i += 65_537) expect(out[i]).toBe((i % chunk.length) % 251);
      remote.handlers?.close();
      await waitFor("the close", c.isClosed);
      expect(h.closed[0]?.stats.bytesFromHost).toBe(pushed);
    },
    SLOW,
  );

  test(
    "a slow host: the relay stops reading the child, and nothing is lost when it recovers",
    async () => {
      const h = start();
      const total = 8 * 1024 * 1024;
      const chunk = new Uint8Array(64 * 1024).map((_, i) => i % 251);
      let accepted = 0;
      let lastProgressAt = 0;
      const pumpClient = (): void => {
        while (accepted < total) {
          const offset = accepted % chunk.length;
          const n = c.socket.write(chunk.subarray(offset));
          if (n <= 0) return;
          accepted += n;
          lastProgressAt = Date.now();
        }
      };
      const handle = await relayWithDrain(h, () => pumpClient());
      const c = handle.c;
      const remote = handle.remote;
      remote.accept = 0;
      pumpClient();
      // Stalled means no progress for a while. A slow machine can only make this look stalled
      // early, which weakens the bound below but cannot fail it.
      await waitFor("the child stalled", () => Date.now() - lastProgressAt > 300);
      expect(accepted).toBeLessThan(total);
      expect(accepted).toBeLessThan(4 * 1024 * 1024);
      remote.accept = Number.POSITIVE_INFINITY;
      remote.handlers?.drain();
      await waitFor("every byte at the host", () => remote.byteCount() === total);
      const got = Buffer.concat(remote.received);
      for (let i = 0; i < total; i += 65_537) expect(got[i]).toBe((i % chunk.length) % 251);
    },
    SLOW,
  );

  async function relayWithDrain(
    h: Harness,
    onDrain: () => void,
  ): Promise<{ c: TestClient; remote: FakeRemote }> {
    const c = await h.client(onDrain);
    c.socket.write(tcpHeader(0));
    await waitFor("the relay", () => h.remotes.length === 1 && h.remotes[0]?.handlers !== null);
    const remote = h.remotes[0];
    if (remote === undefined) throw new Error("no remote");
    return { c, remote };
  }

  test(
    "close(): the socket file is gone, connections end, and close is idempotent",
    async () => {
      const h = start();
      const { c, remote } = await relay(h);
      const idle = await h.client();
      expect(existsSync(suite.socketPath)).toBe(true);
      suite.stop?.();
      expect(existsSync(suite.socketPath)).toBe(false);
      suite.stop?.();
      await waitFor("the relay closed", c.isClosed);
      await waitFor("the idle connection closed", idle.isClosed);
      expect(remote.closeCount).toBeGreaterThan(0);
      await expect(openClient(suite.socketPath)).rejects.toThrow();
    },
    SLOW,
  );

  test(
    "a dial finishing after close() gets no relay",
    async () => {
      const dials: ((r: NetSocketLike) => void)[] = [];
      const h = start({
        connect: () =>
          new Promise((resolve) => {
            dials.push(resolve);
          }),
      });
      const c = await h.client();
      c.socket.write(tcpHeader(0));
      await waitFor("the dial", () => dials.length > 0);
      suite.stop?.();
      const late = new FakeRemote();
      dials[0]?.(late);
      await waitFor("the late socket closed", () => late.closeCount > 0);
      expect(late.handlers).toBeNull();
      expect(h.closed).toEqual([]);
    },
    SLOW,
  );

  test("the socket's directory is created private, and a shared one is refused", () => {
    start();
    expect(statSync(join(suite.dir, "s")).mode & 0o777).toBe(0o700);
    const shared = join(suite.dir, "shared");
    mkdirSync(shared);
    chmodSync(shared, 0o755);
    expect(() =>
      startForwardHost({
        socketPath: join(shared, "f.sock"),
        entries: [],
        resolve: () => Promise.resolve([]),
        connect: () => Promise.reject(new Error("no")),
        log: () => undefined,
      }),
    ).toThrow(/not private/);
    expect(existsSync(join(shared, "f.sock"))).toBe(false);
  });
});
