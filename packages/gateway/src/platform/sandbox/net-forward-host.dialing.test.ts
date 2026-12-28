import { describe, expect, test } from "bun:test";
import { startForwardHost } from "./net-forward-host.ts";
import {
  dns,
  dnsQuery,
  FakeRemote,
  relay,
  SLOW,
  setupStartForwardHost,
  TYPE_A,
  tcpHeader,
  waitFor,
} from "./testing/net-forward-host.test-helpers.ts";

// This code runs only on Linux, so the real-socket tests do too.
describe.skipIf(process.platform !== "linux")("startForwardHost", () => {
  const suite = setupStartForwardHost();
  const { ENTRY, start } = suite;

  test(
    "T with a valid index connects to the allowed address and port, and relays both ways",
    async () => {
      const h = start();
      const { c, remote } = await relay(h);
      expect(h.resolves).toEqual(["api.example.com"]);
      expect(h.connects).toEqual([["93.184.216.34", 8443]]);
      c.socket.write("hello host");
      await waitFor("bytes at the host", () => remote.text() === "hello host");
      remote.push("hello child");
      await waitFor("bytes at the child", () => c.bytes().toString() === "hello child");
    },
    SLOW,
  );

  test(
    "bytes sent with the header, or while dialing, reach the host in order",
    async () => {
      const lookups: ((v: string[]) => void)[] = [];
      const h = start({
        resolve: () =>
          new Promise((resolve) => {
            lookups.push(resolve);
          }),
      });
      const c = await h.client();
      c.socket.write(Uint8Array.from([...tcpHeader(0), 0x61]));
      await waitFor("the lookup", () => lookups.length > 0);
      c.socket.write("bc");
      lookups[0]?.(["93.184.216.34"]);
      await waitFor("the remote", () => h.remotes.length === 1);
      await waitFor("bytes at the host", () => h.remotes[0]?.text() === "abc");
      expect(h.remotes[0]?.text()).toBe("abc");
    },
    SLOW,
  );

  for (const index of [1, 0xffff]) {
    test(
      `T with index ${String(index)}, past the end, closes, and connect is never called`,
      async () => {
        const h = start();
        const c = await h.client();
        c.socket.write(tcpHeader(index));
        await waitFor("the close", c.isClosed);
        expect(h.resolves).toEqual([]);
        expect(h.connects).toEqual([]);
      },
      SLOW,
    );
  }

  test(
    "a byte stream that is neither T nor D closes",
    async () => {
      const h = start();
      const c = await h.client();
      c.socket.write("GET / HTTP/1.1\r\n");
      await waitFor("the close", c.isClosed);
      expect(h.connects).toEqual([]);
    },
    SLOW,
  );

  test(
    "a header split across writes still works",
    async () => {
      const h = start();
      const c = await h.client();
      c.socket.write(Uint8Array.from([0x54]));
      await Bun.sleep(5);
      c.socket.write(Uint8Array.from([0]));
      await Bun.sleep(5);
      c.socket.write(Uint8Array.from([0, 0x7a]));
      await waitFor("the remote", () => h.remotes.length === 1);
      await waitFor("bytes at the host", () => h.remotes[0]?.text() === "z");
      expect(h.remotes[0]?.text()).toBe("z");
    },
    SLOW,
  );

  test(
    "every answer refused closes with one log line, and connect is never called",
    async () => {
      const h = start({
        resolve: () => Promise.resolve(["169.254.169.254", "10.0.0.1", "127.0.0.1"]),
      });
      const c = await h.client();
      c.socket.write(tcpHeader(0));
      await waitFor("the close", c.isClosed);
      expect(h.connects).toEqual([]);
      expect(h.logs).toHaveLength(1);
      expect(h.logs[0]).toContain("api.example.com");
      expect(h.logs[0]).toContain("8443");
      expect(h.logs[0]).toContain("refused address");
      expect(h.logs[0]).not.toContain("169.254");
      expect(h.refused).toEqual(["api.example.com"]);
      expect(h.closed).toEqual([]);
    },
    SLOW,
  );

  test(
    "only a kept address is dialed, in order, stopping at the first success",
    async () => {
      const h = start({
        resolve: () =>
          Promise.resolve(["169.254.169.254", "1.1.1.1", "10.0.0.1", "8.8.8.8", "9.9.9.9"]),
        connect: (ip, port) => {
          h.connects.push([ip, port]);
          if (ip === "1.1.1.1") return Promise.reject(new Error("refused"));
          const remote = new FakeRemote();
          h.remotes.push(remote);
          return Promise.resolve(remote);
        },
      });
      await relay(h);
      expect(h.connects).toEqual([
        ["1.1.1.1", 8443],
        ["8.8.8.8", 8443],
      ]);
      expect(h.logs).toEqual([]);
    },
    SLOW,
  );

  test(
    "the entry's trust decides the answer: an owner entry may reach a private address",
    async () => {
      const h = start({
        entries: [{ ...ENTRY, trust: "owner" }],
        resolve: () => Promise.resolve(["10.0.0.1"]),
      });
      await relay(h);
      expect(h.connects).toEqual([["10.0.0.1", 8443]]);
    },
    SLOW,
  );

  test(
    "connect rejecting closes with one log line, and the host takes the next connection",
    async () => {
      let fail = true;
      const h = start({
        connect: (ip, port) => {
          if (fail) return Promise.reject(new Error("nope 93.184.216.34"));
          h.connects.push([ip, port]);
          const remote = new FakeRemote();
          h.remotes.push(remote);
          return Promise.resolve(remote);
        },
      });
      const c = await h.client();
      c.socket.write(tcpHeader(0));
      await waitFor("the close", c.isClosed);
      expect(h.logs).toHaveLength(1);
      expect(h.logs[0]).toContain("connect failed");
      expect(h.logs[0]).not.toContain("93.184");
      fail = false;
      await relay(h);
      expect(h.connects).toHaveLength(1);
    },
    SLOW,
  );

  test(
    "resolve rejecting closes with one log line",
    async () => {
      const h = start({ resolve: () => Promise.reject(new Error("ENOTFOUND")) });
      const c = await h.client();
      c.socket.write(tcpHeader(0));
      await waitFor("the close", c.isClosed);
      expect(h.logs).toHaveLength(1);
      expect(h.logs[0]).toContain("lookup failed");
      expect(h.connects).toEqual([]);
    },
    SLOW,
  );

  test(
    "a connect that throws synchronously is a failed dial, not a dead host",
    async () => {
      const h = start({
        connect: () => {
          throw new Error("sync");
        },
      });
      const c = await h.client();
      c.socket.write(tcpHeader(0));
      await waitFor("the close", c.isClosed);
      expect((await dns(h, dnsQuery("nope.example.com", TYPE_A))).rcode).toBe(3);
    },
    SLOW,
  );

  test("a second host on a live socket path refuses to start", () => {
    start();
    expect(() =>
      startForwardHost({
        socketPath: suite.socketPath,
        entries: [],
        resolve: () => Promise.resolve([]),
        connect: () => Promise.reject(new Error("no")),
        log: () => undefined,
      }),
    ).toThrow();
  });

  test(
    "no complete header inside the bound: closes",
    async () => {
      const h = start({ headerTimeoutMs: 20 });
      const silent = await h.client();
      const partial = await h.client();
      partial.socket.write(Uint8Array.from([0x54, 0]));
      await waitFor("the silent connection closed", silent.isClosed);
      await waitFor("the partial header closed", partial.isClosed);
      expect(h.connects).toEqual([]);
    },
    SLOW,
  );

  test(
    "no complete datagram inside the bound: closes",
    async () => {
      const h = start({ headerTimeoutMs: 20 });
      const c = await h.client();
      c.socket.write(Uint8Array.from([0x44, 0, 0, 0, 40, 1, 2, 3]));
      await waitFor("the close", c.isClosed);
      expect(c.bytes()).toHaveLength(0);
    },
    SLOW,
  );

  test(
    "a relayed connection has no timeout, however short the header bound",
    async () => {
      const h = start({ headerTimeoutMs: 500 });
      const { c, remote } = await relay(h);
      await Bun.sleep(1000);
      expect(c.isClosed()).toBe(false);
      c.socket.write("still here");
      await waitFor("bytes at the host", () => remote.text() === "still here");
    },
    SLOW,
  );

  test(
    "a dial slower than the bound is not closed by it",
    async () => {
      const lookups: ((v: string[]) => void)[] = [];
      const h = start({
        headerTimeoutMs: 500,
        resolve: () =>
          new Promise((resolve) => {
            lookups.push(resolve);
          }),
      });
      const c = await h.client();
      c.socket.write(tcpHeader(0));
      await waitFor("the lookup", () => lookups.length > 0);
      await Bun.sleep(1000);
      expect(c.isClosed()).toBe(false);
      lookups[0]?.(["93.184.216.34"]);
      await waitFor("the remote", () => h.remotes.length === 1);
    },
    SLOW,
  );
});
