import { describe, expect, test } from "bun:test";
import { byteSocketOf } from "./net-forward-host/host-io.ts";
import { createNameTable } from "./net-forward-host/name-table.ts";
import { HIGH_WATER_BYTES, Outbox } from "./net-forward-host/relay-flow.ts";
import {
  connectTcp,
  type ForwardConnectionStats,
  type ForwardEntry,
  ForwardHost,
  type ForwardHostOptions,
  resolveOnHost,
} from "./net-forward-host.ts";
import {
  dnsFrame,
  dnsQuery,
  FakeRemote,
  parseDnsReply,
  TYPE_A,
  tcpHeader,
  waitFor,
} from "./testing/net-forward-host.test-helpers.ts";

const ENTRY: ForwardEntry = {
  host: "api.example.com",
  port: 8443,
  trust: "package",
  loopbackIp: "127.0.0.2",
};
const SLOT: ForwardEntry = {
  host: null,
  port: 443,
  trust: "first-party",
  loopbackIp: "127.0.0.3",
};

/** A host with no socket: a fake child side, and every remote it dialled. */
function harness(over: Partial<ForwardHostOptions> = {}) {
  const remotes: FakeRemote[] = [];
  const logs: string[] = [];
  const refused: string[] = [];
  const reports: ForwardConnectionStats[] = [];
  const host = new ForwardHost({
    socketPath: "unused",
    entries: [ENTRY, SLOT],
    wildcards: ["*-run.googleapis.com"],
    resolve: () => Promise.resolve(["93.184.216.34"]),
    connect: () => {
      const remote = new FakeRemote();
      remotes.push(remote);
      return Promise.resolve(remote);
    },
    log: (line) => logs.push(line),
    onRefusedName: (name) => refused.push(name),
    onConnectionClosed: (_entry, stats) => reports.push(stats),
    ...over,
  });
  const open = () => {
    const side = new FakeRemote();
    const conn = host.accept(side);
    if (conn === null) throw new Error("turned away");
    const send = (bytes: Uint8Array): void => host.guarded(conn, () => conn.onData(bytes));
    return { side, conn, send };
  };
  return { host, open, remotes, logs, refused, reports };
}

async function relayed(h: ReturnType<typeof harness>) {
  const client = h.open();
  client.send(tcpHeader(0));
  await waitFor("the relay", () => h.remotes[0]?.handlers != null);
  const remote = h.remotes[0];
  if (remote === undefined) throw new Error("no remote");
  return { ...client, remote };
}

const text = (value: string): Uint8Array => new TextEncoder().encode(value);

describe("the header", () => {
  test("an unknown kind, an unknown entry and an unheld pool slot each close the connection", () => {
    const h = harness();
    for (const header of [Uint8Array.from([0x5a, 0, 0]), tcpHeader(9), tcpHeader(1)]) {
      const { side, send } = h.open();
      send(header);
      expect(side.closeCount).toBe(1);
    }
    expect(h.remotes).toEqual([]);
  });

  test("a header may arrive a byte at a time, and one never finished times out", async () => {
    const h = harness({ headerTimeoutMs: 5 });
    const slow = h.open();
    slow.send(Uint8Array.from([0x54]));
    expect(slow.side.closeCount).toBe(0);
    await waitFor("the header timeout", () => slow.side.closeCount === 1);
  });

  test("closeAll closes what is open", () => {
    const h = harness();
    const { side } = h.open();
    h.host.closeAll();
    expect(side.closeCount).toBe(1);
  });
});

describe("a T connection", () => {
  test("relays both ways, half-closes each way, then reports and closes", async () => {
    const h = harness();
    const { side, conn, send, remote } = await relayed(h);
    send(text("hello"));
    remote.push("world!");
    expect(remote.text()).toBe("hello");
    expect(side.text()).toBe("world!");
    conn.onEnd();
    expect(remote.finCount).toBe(1);
    remote.handlers?.end();
    expect(side.finCount).toBe(1);
    expect(side.closeCount).toBe(1);
    expect(h.reports).toEqual([expect.objectContaining({ bytesToHost: 5, bytesFromHost: 6 })]);
  });

  test("what the child sends during the dial reaches the host once it connects", async () => {
    let release!: (remote: FakeRemote) => void;
    const h = harness({
      connect: () =>
        new Promise((done) => {
          release = done;
        }),
    });
    const { conn, send } = h.open();
    send(Uint8Array.from([...tcpHeader(0), ...text("early")]));
    send(text(" bird"));
    conn.onEnd();
    await waitFor("the dial", () => release !== undefined);
    const remote = new FakeRemote();
    release(remote);
    await waitFor("the leftover", () => remote.finCount === 1);
    expect(remote.text()).toBe("early bird");
  });

  test("too much sent during the dial closes the connection", () => {
    const h = harness({ connect: () => new Promise(() => undefined) });
    const { side, send } = h.open();
    send(tcpHeader(0));
    send(new Uint8Array(HIGH_WATER_BYTES + 1));
    expect(side.closeCount).toBe(1);
  });

  test("a slow host pauses the child until it drains", async () => {
    const h = harness();
    const { side, send, remote } = await relayed(h);
    const pausedBefore = side.pauseCount;
    const resumedBefore = side.resumeCount;
    remote.accept = 0;
    send(new Uint8Array(HIGH_WATER_BYTES + 1));
    expect(side.pauseCount).toBe(pausedBefore + 1);
    remote.accept = Number.POSITIVE_INFINITY;
    remote.handlers?.drain();
    expect(side.resumeCount).toBe(resumedBefore + 1);
    expect(remote.byteCount()).toBe(HIGH_WATER_BYTES + 1);
  });

  test("a child that closes outright still gets its bytes to the host", async () => {
    const h = harness();
    const { conn, send, remote } = await relayed(h);
    send(text("last words"));
    conn.onClose();
    expect(remote.text()).toBe("last words");
    expect(remote.finCount).toBe(1);
  });

  test("a host that closes outright ends the child's side", async () => {
    const h = harness();
    const { side, remote } = await relayed(h);
    remote.push("bye");
    remote.handlers?.close();
    expect(side.text()).toBe("bye");
    expect(side.finCount).toBe(1);
  });

  test("a remote socket that is gone closes the connection", async () => {
    const h = harness();
    const { side, send, remote } = await relayed(h);
    remote.writeResult = -1;
    send(text("x"));
    expect(side.closeCount).toBe(1);
  });

  test("a failed lookup, a refused address and a failed connect are each logged and closed", async () => {
    const cases: [Partial<ForwardHostOptions>, string][] = [
      [{ resolve: () => Promise.reject(new Error("no")) }, "lookup failed"],
      [{ resolve: () => Promise.resolve(["127.0.0.1"]) }, "refused address"],
      [{ connect: () => Promise.reject(new Error("no")) }, "connect failed"],
    ];
    for (const [over, reason] of cases) {
      const h = harness(over);
      const { side, send } = h.open();
      send(tcpHeader(0));
      await waitFor("the close", () => side.closeCount === 1);
      expect(h.logs).toEqual([`net-forward: api.example.com:8443: ${reason}`]);
    }
  });

  test("a child that hangs up during the dial gets the new remote closed", async () => {
    let release!: (remote: FakeRemote) => void;
    const h = harness({
      connect: () =>
        new Promise((done) => {
          release = done;
        }),
    });
    const { conn, send } = h.open();
    send(tcpHeader(0));
    await waitFor("the dial", () => release !== undefined);
    conn.onClose();
    const remote = new FakeRemote();
    release(remote);
    await waitFor("the remote's close", () => remote.closeCount > 0);
    expect(remote.closeCount).toBe(1);
  });
});

describe("a D connection", () => {
  const ask = (h: ReturnType<typeof harness>, name: string) => {
    const client = h.open();
    client.send(dnsFrame(dnsQuery(name, TYPE_A)));
    return client;
  };

  test("answers a declared name and closes", () => {
    const h = harness();
    const { side } = ask(h, "api.example.com");
    expect(parseDnsReply(Buffer.concat(side.received))).toEqual({
      rcode: 0,
      address: "127.0.0.2",
    });
    expect(side.closeCount).toBe(1);
  });

  test("a wildcard name takes the pool slot, and a T connection on that slot resolves it", async () => {
    const asked: string[] = [];
    const h = harness({
      resolve: (name) => {
        asked.push(name);
        return Promise.resolve(["93.184.216.34"]);
      },
    });
    ask(h, "a-run.googleapis.com");
    const full = ask(h, "b-run.googleapis.com");
    expect(parseDnsReply(Buffer.concat(full.side.received)).rcode).toBe(2);
    expect(h.logs).toEqual(["net-forward: b-run.googleapis.com: wildcard pool full"]);
    h.open().send(tcpHeader(1));
    await waitFor("the dial", () => h.remotes.length === 1);
    expect(asked).toEqual(["a-run.googleapis.com"]);
  });

  test("an undeclared name is refused, reported and logged", () => {
    const h = harness();
    ask(h, "evil.example.com");
    expect(h.refused).toEqual(["evil.example.com"]);
    expect(h.logs).toEqual(["net-forward: evil.example.com: undeclared name"]);
  });

  test("the frame may arrive in pieces, and the reply waits for a slow reader", () => {
    const h = harness();
    const { side, conn, send } = h.open();
    side.accept = 3;
    const frame = dnsFrame(dnsQuery("api.example.com", TYPE_A));
    for (const byte of frame) send(Uint8Array.from([byte]));
    expect(side.closeCount).toBe(0);
    side.accept = Number.POSITIVE_INFINITY;
    conn.onDrain();
    expect(side.closeCount).toBe(1);
    expect(parseDnsReply(Buffer.concat(side.received)).address).toBe("127.0.0.2");
  });

  test("an entry index, an empty datagram, trailing bytes and a non-query close unanswered", () => {
    const h = harness();
    for (const bytes of [
      Uint8Array.from([0x44, 0, 1]),
      Uint8Array.from([0x44, 0, 0, 0, 0]),
      Uint8Array.from([0x44, 0, 0, 0, 1, 7, 7]),
      Uint8Array.from([0x44, 0, 0, 0, 1, 7]),
    ]) {
      const { side, send } = h.open();
      send(bytes);
      expect(side.closeCount).toBe(1);
      expect(side.received).toEqual([]);
    }
  });
});

describe("the name table", () => {
  test("a slot is named only while a wildcard still covers it", () => {
    const wildcards = ["*-run.googleapis.com"];
    const table = createNameTable([ENTRY, SLOT], wildcards);
    expect(table.isDeclared("API.other")).toBe(false);
    expect(table.addressFor("a-run.googleapis.com")).toBe("127.0.0.3");
    expect(table.addressFor("a-run.googleapis.com")).toBe("127.0.0.3");
    expect(table.addressFor("b-run.googleapis.com")).toBeNull();
    expect(table.nameOnSlot(1)).toBe("a-run.googleapis.com");
    wildcards.length = 0;
    expect(table.nameOnSlot(1)).toBeNull();
  });
});

describe("Outbox", () => {
  test("keeps what a partial write left and sends it in order", () => {
    const to = new FakeRemote();
    to.accept = 2;
    const out = new Outbox(
      to,
      () => undefined,
      () => undefined,
    );
    out.send(text("abcd"));
    out.send(text("ef"));
    to.accept = 1;
    out.flush();
    expect(out.bytes).toBe(3);
    to.accept = Number.POSITIVE_INFINITY;
    out.flush();
    expect(to.text()).toBe("abcdef");
    expect(out.bytes).toBe(0);
  });
});

describe("the production socket helpers", () => {
  test("byteSocketOf half-closes with no argument and closes with end", () => {
    const calls: unknown[][] = [];
    const side = byteSocketOf({
      write: (data) => (data as Uint8Array).length,
      shutdown: (...args: unknown[]) => {
        calls.push(["shutdown", ...args]);
      },
      end: () => calls.push(["end"]),
      pause: () => {
        calls.push(["pause"]);
      },
      resume: () => {
        calls.push(["resume"]);
      },
    });
    expect(side.write(text("abc"))).toBe(3);
    side.shutdownWrite();
    side.pause();
    side.resume();
    side.close();
    expect(calls).toEqual([["shutdown"], ["pause"], ["resume"], ["end"]]);
  });

  test("resolveOnHost returns the host's addresses", async () => {
    expect(await resolveOnHost("127.0.0.1")).toEqual(["127.0.0.1"]);
  });

  test("connectTcp relays a real loopback socket, replaying events that came early", async () => {
    let server: Bun.Socket<undefined> | undefined;
    const got: Uint8Array[] = [];
    const listener = Bun.listen<undefined>({
      hostname: "127.0.0.1",
      port: 0,
      socket: {
        open(socket) {
          server = socket;
          socket.write("greeting");
        },
        data(_socket, chunk) {
          got.push(new Uint8Array(chunk));
        },
      },
    });
    try {
      const remote = await connectTcp("127.0.0.1", listener.port);
      await waitFor("the server's side", () => server !== undefined);
      await Bun.sleep(20);
      const seen: string[] = [];
      let closed = false;
      remote.setHandlers({
        data: (chunk) => seen.push(Buffer.from(chunk).toString()),
        drain: () => undefined,
        end: () => undefined,
        close: () => {
          closed = true;
        },
      });
      await waitFor("the greeting", () => seen.join("") === "greeting");
      remote.pause();
      remote.resume();
      remote.write(text("ping"));
      await waitFor("the ping", () => Buffer.concat(got).toString() === "ping");
      server?.end();
      remote.close();
      await waitFor("the close", () => closed);
      expect(seen.join("")).toBe("greeting");
      expect(Buffer.concat(got).toString()).toBe("ping");
    } finally {
      listener.stop(true);
    }
  });
});

describe("a bug while bytes are relayed", () => {
  test("closes that connection, both sides, and leaves the next one working", async () => {
    const h = harness();
    const broken = await relayed(h);
    const next = h.open();
    next.send(tcpHeader(0));
    await waitFor("the second relay", () => h.remotes[1]?.handlers != null);
    broken.remote.write = () => {
      throw new Error("write failed");
    };
    expect(() => broken.send(text("x"))).not.toThrow();
    expect(broken.side.closeCount).toBe(1);
    expect(broken.remote.closeCount).toBe(1);

    next.send(text("y"));
    expect(h.remotes[1]?.text()).toBe("y");
    expect(next.side.closeCount).toBe(0);
  });
});
