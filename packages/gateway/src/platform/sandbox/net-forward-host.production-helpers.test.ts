import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openForwarderSession } from "./linux-forwarder.ts";
import {
  connectTcp,
  type ForwardConnectionStats,
  type ForwardEntry,
  ForwardHost,
  type NetSocketLike,
  planForwardEntries,
  resolveOnHost,
} from "./net-forward-host.ts";
import {
  dnsFrame,
  dnsQuery,
  FakeRemote,
  openClient,
  policy,
  SLOW,
  setupStartForwardHost,
  type TestClient,
  TYPE_A,
  tcpHeader,
  waitFor,
} from "./testing/net-forward-host.test-helpers.ts";

/** A unix side for driving `ForwardHost` with no socket at all. */
function fakeSide(over: { close?: () => void } = {}) {
  const side = {
    closeCount: 0,
    write: (data: Uint8Array): number => data.length,
    shutdownWrite: (): void => undefined,
    close: (): void => {
      side.closeCount += 1;
      over.close?.();
    },
    pause: (): void => undefined,
    resume: (): void => undefined,
  };
  return side;
}

describe("ForwardHost, with no socket", () => {
  const ENTRY: ForwardEntry = {
    host: "api.example.com",
    port: 443,
    trust: "package",
    loopbackIp: "127.0.0.2",
  };
  const base = {
    socketPath: "unused",
    entries: [ENTRY],
    resolve: () => Promise.resolve(["93.184.216.34"]),
    log: () => undefined,
  };

  test("a dial in flight holds its slot after the child's side closes", async () => {
    let dials = 0;
    const host = new ForwardHost({
      ...base,
      connect: () => {
        dials += 1;
        return new Promise<NetSocketLike>(() => undefined);
      },
    });
    const conns = Array.from({ length: 256 }, () => {
      const conn = host.accept(fakeSide());
      if (conn === null) throw new Error("turned away below the cap");
      conn.onData(tcpHeader(0));
      return conn;
    });
    await waitFor("every dial in flight", () => dials === 256);
    for (const conn of conns) conn.onClose();
    expect(host.accept(fakeSide())).toBeNull();
  });

  /** A relay running over a fake side and a fake remote, and what it reported on closing. */
  async function relayOver(side: ReturnType<typeof fakeSide>, remote: FakeRemote) {
    const reports: ForwardConnectionStats[] = [];
    const host = new ForwardHost({
      ...base,
      connect: () => Promise.resolve(remote),
      onConnectionClosed: (_entry, stats) => reports.push(stats),
    });
    const conn = host.accept(side);
    if (conn === null) throw new Error("turned away");
    conn.onData(tcpHeader(0));
    await waitFor("the relay", () => remote.handlers !== null);
    return { host, conn, reports };
  }

  test("a remote whose close throws still closes the child's side and reports", async () => {
    const side = fakeSide();
    const remote = new FakeRemote();
    remote.close = () => {
      remote.closeCount += 1;
      throw new Error("remote close");
    };
    const { host, conn, reports } = await relayOver(side, remote);
    host.closeConn(conn);
    expect(remote.closeCount).toBe(1);
    expect(side.closeCount).toBe(1);
    expect(reports).toHaveLength(1);
  });

  test("a child's side whose close throws still closes the remote and reports", async () => {
    const side = fakeSide({
      close: () => {
        throw new Error("side close");
      },
    });
    const remote = new FakeRemote();
    const { host, conn, reports } = await relayOver(side, remote);
    host.closeConn(conn);
    expect(remote.closeCount).toBe(1);
    expect(side.closeCount).toBe(1);
    expect(reports).toHaveLength(1);
  });
});

// This code runs only on Linux, so the real-socket tests do too.
describe.skipIf(process.platform !== "linux")("startForwardHost", () => {
  const { start } = setupStartForwardHost();

  describe("the production helpers", () => {
    test(
      "connectTcp relays both ways with half-close, and holds events until handlers are set",
      async () => {
        const seen: string[] = [];
        const server = Bun.listen<null>({
          hostname: "127.0.0.1",
          port: 0,
          allowHalfOpen: true,
          data: null,
          socket: {
            open(s) {
              s.write("greeting");
            },
            data(_s, chunk) {
              seen.push(Buffer.from(chunk).toString());
            },
            end(s) {
              seen.push("<fin>");
              s.write("after-fin");
              s.shutdown();
            },
          },
        });
        try {
          const remote = await connectTcp("127.0.0.1", server.port);
          const got: string[] = [];
          let finished = false;
          await Bun.sleep(20);
          // Once this side has sent its own FIN, Bun reports the far end's FIN as `close` alone.
          remote.setHandlers({
            data: (chunk) => got.push(Buffer.from(chunk).toString()),
            drain: () => undefined,
            end: () => {
              finished = true;
            },
            close: () => {
              finished = true;
            },
          });
          await waitFor("the greeting", () => got.join("") === "greeting");
          expect(remote.write(new TextEncoder().encode("ping"))).toBe(4);
          await waitFor("the write", () => seen.includes("ping"));
          remote.shutdownWrite();
          await waitFor("the far end's FIN", () => finished);
          expect(seen).toContain("<fin>");
          expect(got.join("")).toBe("greetingafter-fin");
          remote.pause();
          remote.resume();
          remote.close();
        } finally {
          server.stop(true);
        }
      },
      SLOW,
    );

    test(
      "connectTcp rejects when nothing listens",
      async () => {
        const server = Bun.listen<null>({
          hostname: "127.0.0.1",
          port: 0,
          data: null,
          socket: { data: () => undefined },
        });
        const port = server.port;
        server.stop(true);
        await expect(connectTcp("127.0.0.1", port)).rejects.toThrow();
      },
      SLOW,
    );

    test(
      "resolveOnHost returns addresses",
      async () => {
        expect(await resolveOnHost("127.0.0.1")).toEqual(["127.0.0.1"]);
      },
      SLOW,
    );

    test(
      "the host relays end to end through connectTcp",
      async () => {
        const server = Bun.listen<null>({
          hostname: "127.0.0.1",
          port: 0,
          allowHalfOpen: true,
          data: null,
          socket: {
            data(s, chunk) {
              s.write(Buffer.from(chunk).toString().toUpperCase());
            },
            end(s) {
              s.shutdown();
            },
          },
        });
        try {
          const h = start({
            entries: [
              { host: "localhost", port: server.port, trust: "owner", loopbackIp: "127.0.0.2" },
            ],
            resolve: () => Promise.resolve(["127.0.0.1"]),
            connect: connectTcp,
          });
          const c = await h.client();
          c.socket.write(tcpHeader(0));
          c.socket.write("shout");
          await waitFor("the echo", () => c.bytes().toString() === "SHOUT");
          c.socket.shutdown();
          await waitFor("the close", () => h.closed.length === 1);
          expect(h.closed[0]?.stats).toMatchObject({ bytesToHost: 5, bytesFromHost: 5 });
        } finally {
          server.stop(true);
        }
      },
      SLOW,
    );
  });
});

// The session is the production path's only door to the host: what it is given must reach it.
describe.skipIf(process.platform !== "linux")("openForwarderSession's observation hooks", () => {
  let runtime: string;
  const savedRuntime = process.env["XDG_RUNTIME_DIR"];
  const clients: TestClient[] = [];

  beforeEach(() => {
    runtime = mkdtempSync(join(tmpdir(), "nfh-session-"));
  });

  afterEach(() => {
    for (const c of clients.splice(0)) c.socket.terminate();
    if (savedRuntime === undefined) delete process.env["XDG_RUNTIME_DIR"];
    else process.env["XDG_RUNTIME_DIR"] = savedRuntime;
    rmSync(runtime, { recursive: true, force: true });
  });

  test(
    "reach the host: an undeclared lookup is refused, a relayed declared connection is used",
    async () => {
      process.env["XDG_RUNTIME_DIR"] = runtime;
      const cwd = mkdtempSync(join(runtime, "cwd-"));
      const sessionPolicy = policy(["api.example.com:8443"]);
      const refused: string[] = [];
      const closed: ForwardEntry[] = [];
      const remotes: FakeRemote[] = [];
      const before = new Set(readdirSync(runtime));
      const session = openForwarderSession({
        policy: sessionPolicy,
        cwd,
        helperPath: "/opt/helper",
        entries: planForwardEntries(sessionPolicy),
        innerArgv: ["/usr/bin/bwrap", "--seccomp", "3", "/opt/app"],
        resolvConfTarget: "/etc/resolv.conf",
        log: () => undefined,
        resolve: () => Promise.resolve(["93.184.216.34"]),
        connect: () => {
          const remote = new FakeRemote();
          remotes.push(remote);
          return Promise.resolve(remote);
        },
        onRefusedName: (name) => refused.push(name),
        onConnectionClosed: (entry) => closed.push(entry),
      });
      try {
        const dir = readdirSync(runtime).find((d) => !before.has(d)) ?? "";
        const socketPath = join(runtime, dir, "s");
        const open = async (): Promise<TestClient> => {
          const c = await openClient(socketPath);
          clients.push(c);
          return c;
        };

        const lookup = await open();
        lookup.socket.write(dnsFrame(dnsQuery("undeclared.invalid", TYPE_A)));
        await waitFor("the DNS reply and close", lookup.isClosed);
        expect(refused).toEqual(["undeclared.invalid"]);

        const relayed = await open();
        relayed.socket.write(tcpHeader(0));
        await waitFor("the relay", () => remotes[0]?.handlers != null);
        relayed.socket.end();
        remotes[0]?.handlers?.end();
        await waitFor("the relay's close", () => closed.length > 0);
        expect(closed.map((e) => [e.host, e.port])).toEqual([["api.example.com", 8443]]);
      } finally {
        session.close();
      }
    },
    SLOW,
  );
});
