import { describe, expect, test } from "bun:test";
import type { NetSocketLike } from "./net-forward-host.ts";
import {
  dns,
  dnsFrame,
  dnsQuery,
  FakeRemote,
  type Harness,
  relay,
  SLOW,
  setupStartForwardHost,
  type TestClient,
  TYPE_A,
  tcpHeader,
  waitFor,
} from "./testing/net-forward-host.test-helpers.ts";

// This code runs only on Linux, so the real-socket tests do too.
describe.skipIf(process.platform !== "linux")("startForwardHost", () => {
  const { ENTRY, start } = setupStartForwardHost();

  /** Retries until the host answers rather than turning the connection away. */
  async function dnsOnceASlotIsFree(h: Harness): Promise<Uint8Array> {
    for (;;) {
      const c = await h.client();
      c.socket.write(dnsFrame(dnsQuery("api.example.com", TYPE_A)));
      await waitFor("an answer or a refusal", c.isClosed);
      if (c.bytes().length > 0) return c.bytes();
      await Bun.sleep(2);
    }
  }

  test(
    "256 open connections, then the 257th closes at once; after one closes a new one works",
    async () => {
      const h = start({ headerTimeoutMs: 600_000 });
      const open: TestClient[] = [];
      for (let i = 0; i < 256; i += 1) open.push(await h.client());
      // A round trip per client would be slow; the last one's header proves all 256 were accepted.
      open[255]?.socket.write(tcpHeader(0));
      await waitFor("the 256th accepted", () => h.remotes.length === 1);
      const over = await h.client();
      await waitFor("the 257th closed", over.isClosed);
      expect(h.remotes).toHaveLength(1);

      open[0]?.socket.terminate();
      await dnsOnceASlotIsFree(h);
      expect(open.slice(1).every((c) => !c.isClosed())).toBe(true);
    },
    SLOW,
  );

  test(
    "a dial that settles after the child hung up leaves its socket closed and its slot free",
    async () => {
      const pending: ((r: NetSocketLike) => void)[] = [];
      const h = start({
        headerTimeoutMs: 600_000,
        connect: () => new Promise((resolve) => pending.push(resolve)),
      });
      const open: TestClient[] = [];
      for (let i = 0; i < 256; i += 1) {
        const c = await h.client();
        c.socket.write(tcpHeader(0));
        open.push(c);
      }
      await waitFor("every dial in flight", () => pending.length === 256);
      for (const c of open) c.socket.terminate();
      await waitFor("the child's closes seen", () => open.every((c) => c.isClosed()));

      const late = pending.map(() => new FakeRemote());
      pending.forEach((settle, i) => {
        const remote = late[i];
        if (remote !== undefined) settle(remote);
      });
      await waitFor("every late socket closed", () => late.every((r) => r.closeCount > 0));
      expect(late.every((r) => r.closeCount > 0)).toBe(true);

      const answer = await dnsOnceASlotIsFree(h);
      expect(answer.length).toBeGreaterThan(0);
    },
    SLOW,
  );

  test(
    "D for an undeclared name: NXDOMAIN, onRefusedName called, one log line",
    async () => {
      const h = start();
      expect(await dns(h, dnsQuery("evil.example.org", TYPE_A))).toEqual({
        rcode: 3,
        address: null,
      });
      expect(h.refused).toEqual(["evil.example.org"]);
      expect(h.logs).toHaveLength(1);
      expect(h.logs[0]).toContain("evil.example.org");
      expect(h.connects).toEqual([]);
      expect(h.resolves).toEqual([]);
    },
    SLOW,
  );

  test(
    "the same refused name 1000 times logs once per minute, whatever the callback count",
    async () => {
      let at = 5000;
      const h = start({ now: () => at });
      const c0 = dnsQuery("evil.example.org", TYPE_A);
      for (let i = 0; i < 1000; i += 1) await dns(h, c0);
      expect(h.logs).toHaveLength(1);
      expect(h.refused).toHaveLength(1000);
      at += 60_000;
      await dns(h, c0);
      expect(h.logs).toHaveLength(2);
    },
    SLOW,
  );

  test(
    "a refused name reaches the log sanitised",
    async () => {
      const h = start();
      const raw = Uint8Array.from([
        0xbe,
        0xef,
        0x01,
        0,
        0,
        1,
        0,
        0,
        0,
        0,
        0,
        0,
        9,
        ...Buffer.from('a"b c=d\tx', "latin1"),
        0,
        0,
        1,
        0,
        1,
      ]);
      expect((await dns(h, raw)).rcode).toBe(3);
      expect(h.logs).toHaveLength(1);
      expect(h.logs[0]).toContain("a?b?c?dx");
      expect(h.logs[0]).not.toContain('"');
      expect(h.refused).toEqual(["a?b?c?dx"]);
    },
    SLOW,
  );

  test(
    "the log never contains relayed bytes",
    async () => {
      const h = start({
        connect: (ip, port) => {
          h.connects.push([ip, port]);
          if (h.connects.length === 2) return Promise.reject(new Error("SECRET-ERROR"));
          const remote = new FakeRemote();
          h.remotes.push(remote);
          return Promise.resolve(remote);
        },
      });
      const { c, remote } = await relay(h);
      c.socket.write("SECRET-TO-HOST");
      await waitFor("bytes at the host", () => remote.text() === "SECRET-TO-HOST");
      remote.push("SECRET-FROM-HOST");
      await waitFor("bytes at the child", () => c.bytes().length > 0);
      c.socket.terminate();
      await waitFor("the relay closed", () => h.closed.length === 1);
      const failed = await h.client();
      failed.socket.write(
        Uint8Array.from([...tcpHeader(0), ...Buffer.from("SECRET-WHILE-DIALING")]),
      );
      await waitFor("the failed dial closed", failed.isClosed);
      const rude = await h.client();
      rude.socket.write("SECRET-AS-HEADER");
      await waitFor("the bad header closed", rude.isClosed);
      expect(h.logs.length).toBeGreaterThan(0);
      expect(h.logs.join("\n")).not.toContain("SECRET");
    },
    SLOW,
  );

  test(
    "onConnectionClosed fires once per finished T connection, with counts in both directions",
    async () => {
      let at = 1000;
      const h = start({ now: () => at });
      const { c, remote } = await relay(h);
      c.socket.write("12345");
      await waitFor("bytes at the host", () => remote.byteCount() === 5);
      remote.push("abc");
      await waitFor("bytes at the child", () => c.bytes().length === 3);
      at = 3500;
      c.socket.terminate();
      await waitFor("the report", () => h.closed.length > 0);
      await Bun.sleep(10);
      expect(h.closed).toEqual([
        {
          entry: ENTRY,
          stats: { startedAtMs: 1000, durationMs: 2500, bytesToHost: 5, bytesFromHost: 3 },
        },
      ]);
      expect(remote.closeCount).toBeGreaterThan(0);
    },
    SLOW,
  );

  test(
    "nothing is reported for a T connection that never relayed, or for D",
    async () => {
      const h = start({ resolve: () => Promise.resolve(["169.254.169.254"]) });
      const c = await h.client();
      c.socket.write(tcpHeader(0));
      await waitFor("the close", c.isClosed);
      await dns(h, dnsQuery("api.example.com", TYPE_A));
      expect(h.closed).toEqual([]);
    },
    SLOW,
  );

  test(
    "throwing callbacks never take down the host",
    async () => {
      const h = start({
        log: () => {
          throw new Error("log");
        },
        onRefusedName: () => {
          throw new Error("refused");
        },
        onConnectionClosed: () => {
          throw new Error("closed");
        },
      });
      expect((await dns(h, dnsQuery("evil.example.org", TYPE_A))).rcode).toBe(3);
      const { c } = await relay(h);
      c.socket.terminate();
      await waitFor("the close", c.isClosed);
      await Bun.sleep(10);
      const again = await relay(h);
      expect(again.remote.closeCount).toBe(0);
    },
    SLOW,
  );
});
