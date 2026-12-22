import { beforeAll, describe, expect, test } from "bun:test";
import {
  answerDnsFrame,
  bunProbe,
  bwrapUsable,
  CONNECT_AND_HALF_CLOSE,
  helperBuilt,
  IS_LINUX,
  outerBwrap,
  REQUIRED,
  RESOLVER_IP,
  ready,
  run,
  setupHelperUnderBwrap,
  TEST_TIMEOUT_MS,
} from "./testing/linux-helper-launcher.test-helpers.ts";

describe.skipIf(!IS_LINUX || (!ready && !REQUIRED))("nimbus-sandbox-helper under bwrap", () => {
  const scene = setupHelperUnderBwrap();
  const { helperArgs } = scene;

  beforeAll(() => {
    expect(helperBuilt()).toBe(true);
    expect(bwrapUsable()).toBe(true);
  });

  test(
    "a connection reaches the target with its entry's header, and half-close works both ways",
    async () => {
      scene.target.behaviour = (conn, event) => {
        if (event === "end") conn.socket.end("world");
      };
      const r = await run([...outerBwrap(), ...helperArgs(bunProbe(CONNECT_AND_HALF_CLOSE))]);
      expect(r).toEqual({ exitCode: 0, stdout: JSON.stringify({ got: "world" }), stderr: "" });
      expect(scene.target.conns).toHaveLength(1);
      expect([...(scene.target.conns[0]?.bytes ?? [])]).toEqual([
        0x54,
        0x00,
        0x07,
        ...Buffer.from("hello"),
      ]);
    },
    TEST_TIMEOUT_MS,
  );

  test(
    "the entry index keeps both of its bytes",
    async () => {
      scene.target.behaviour = (conn, event) => {
        if (event === "end") conn.socket.end("world");
      };
      const r = await run([
        ...outerBwrap(),
        ...helperArgs(bunProbe(CONNECT_AND_HALF_CLOSE), ["127.0.0.2:443:65535"]),
      ]);
      expect(r.exitCode).toBe(0);
      expect([...(scene.target.conns[0]?.bytes.subarray(0, 3) ?? [])]).toEqual([0x54, 0xff, 0xff]);
    },
    TEST_TIMEOUT_MS,
  );

  test(
    "a full-duplex transfer larger than every buffer arrives whole",
    async () => {
      // The target echoes with backpressure, so a relay blocked on one direction deadlocks here.
      let echoing = false;
      scene.target.behaviour = (conn) => {
        if (echoing) return;
        echoing = true;
        const { socket } = conn;
        socket.removeAllListeners("data");
        const rest = conn.bytes.subarray(3);
        if (rest.length > 0) socket.write(rest);
        socket.pipe(socket);
      };
      const script = `
const net = require("node:net");
const size = 8 * 1024 * 1024;
const data = Buffer.alloc(size);
for (let i = 0; i < size; i += 1) data[i] = i % 251;
const s = net.connect({ host: "127.0.0.2", port: 443, allowHalfOpen: true });
let received = 0;
let intact = true;
s.on("data", (d) => {
  for (let i = 0; i < d.length; i += 1) if (d[i] !== (received + i) % 251) intact = false;
  received += d.length;
  if (received === size) { console.log(JSON.stringify({ received, intact })); process.exit(0); }
});
s.on("connect", () => s.write(data));
s.on("close", () => { console.log(JSON.stringify({ received, intact })); process.exit(1); });
`;
      const r = await run([...outerBwrap(), ...helperArgs(bunProbe(script))]);
      expect(r.stderr).toBe("");
      expect(JSON.parse(r.stdout)).toEqual({ received: 8 * 1024 * 1024, intact: true });
      expect(r.exitCode).toBe(0);
    },
    TEST_TIMEOUT_MS,
  );

  test(
    "a datagram reaches the target framed, and the reply reaches the sender",
    async () => {
      scene.target.behaviour = (conn) => answerDnsFrame(conn, Buffer.from("reply"));
      const script = `
const dgram = require("node:dgram");
const s = dgram.createSocket("udp4");
s.on("message", (m) => { console.log(JSON.stringify({ got: m.toString() })); process.exit(0); });
s.send(Buffer.from("query"), 53, ${JSON.stringify(RESOLVER_IP)});
setTimeout(() => { console.log(JSON.stringify({ got: null })); process.exit(1); }, 20000);
`;
      const r = await run([...outerBwrap(), ...helperArgs(bunProbe(script))]);
      expect(r).toEqual({ exitCode: 0, stdout: JSON.stringify({ got: "reply" }), stderr: "" });
      expect(scene.target.conns).toHaveLength(1);
      expect([...(scene.target.conns[0]?.bytes ?? [])]).toEqual([
        0x44,
        0x00,
        0x00,
        0x00,
        0x05,
        ...Buffer.from("query"),
      ]);
    },
    TEST_TIMEOUT_MS,
  );

  test(
    "a datagram over 4096 bytes is dropped, and one of 4096 is relayed",
    async () => {
      scene.target.behaviour = (conn) => answerDnsFrame(conn, Buffer.from("r"));
      const script = `
const dgram = require("node:dgram");
const s = dgram.createSocket("udp4");
s.on("message", () => { console.log(JSON.stringify({ replied: true })); process.exit(0); });
s.send(Buffer.alloc(4097), 53, ${JSON.stringify(RESOLVER_IP)});
s.send(Buffer.alloc(4096), 53, ${JSON.stringify(RESOLVER_IP)});
setTimeout(() => { console.log(JSON.stringify({ replied: false })); process.exit(1); }, 20000);
`;
      const r = await run([...outerBwrap(), ...helperArgs(bunProbe(script))]);
      expect(JSON.parse(r.stdout)).toEqual({ replied: true });
      expect(scene.target.conns).toHaveLength(1);
      expect(scene.target.conns[0]?.bytes.length).toBe(5 + 4096);
    },
    TEST_TIMEOUT_MS,
  );

  test(
    "a zero-byte datagram opens no connection to the target",
    async () => {
      scene.target.behaviour = (conn) => answerDnsFrame(conn, Buffer.from("r"));
      // The second datagram's reply is what shows the forwarder had already taken the first.
      const script = `
const dgram = require("node:dgram");
const s = dgram.createSocket("udp4");
s.on("message", () => { console.log(JSON.stringify({ replied: true })); process.exit(0); });
s.send(Buffer.alloc(0), 53, ${JSON.stringify(RESOLVER_IP)}, () => {
  s.send(Buffer.from("query"), 53, ${JSON.stringify(RESOLVER_IP)});
});
setTimeout(() => { console.log(JSON.stringify({ replied: false })); process.exit(1); }, 20000);
`;
      const r = await run([...outerBwrap(), ...helperArgs(bunProbe(script))]);
      expect(JSON.parse(r.stdout)).toEqual({ replied: true });
      expect(scene.target.conns).toHaveLength(1);
      expect(scene.target.conns[0]?.bytes.length).toBe(5 + "query".length);
    },
    TEST_TIMEOUT_MS,
  );

  test(
    "a reply of 4096 bytes reaches the sender, and one of 4097 does not",
    async () => {
      // The query's first byte says how large a reply the target sends.
      scene.target.behaviour = (conn) => {
        const large = conn.bytes[5] === 0x62; // "b"
        answerDnsFrame(conn, Buffer.alloc(large ? 4097 : 4096, 0x72));
      };
      const script = `
const dgram = require("node:dgram");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const s = dgram.createSocket("udp4");
const sizes = [];
s.on("message", (m) => { sizes.push(m.length); });
s.send(Buffer.from("a"), 53, ${JSON.stringify(RESOLVER_IP)});
const by = Date.now() + 20000;
while (sizes.length === 0 && Date.now() < by) await sleep(20);
const afterFit = sizes.length;
s.send(Buffer.from("b"), 53, ${JSON.stringify(RESOLVER_IP)});
await sleep(1000);
console.log(JSON.stringify({ afterFit, sizes }));
process.exit(0);
`;
      const r = await run([...outerBwrap(), ...helperArgs(bunProbe(script))]);
      expect(JSON.parse(r.stdout)).toEqual({ afterFit: 1, sizes: [4096] });
      // Both reached the target, so the one that never arrived was dropped on its way back.
      expect(scene.target.conns).toHaveLength(2);
    },
    TEST_TIMEOUT_MS,
  );

  test(
    "a datagram's relay gives up 5 seconds after an unanswered query",
    async () => {
      const script = `
const dgram = require("node:dgram");
const s = dgram.createSocket("udp4");
s.send(Buffer.from("query"), 53, ${JSON.stringify(RESOLVER_IP)});
setTimeout(() => process.exit(0), 10000);
`;
      const r = await run([...outerBwrap(), ...helperArgs(bunProbe(script))]);
      expect(r.exitCode).toBe(0);
      const conn = scene.target.conns[0];
      expect(conn?.endedAtMs).not.toBeNull();
      const waited = (conn?.endedAtMs ?? 0) - (conn?.openedAtMs ?? 0);
      // Well before the probe's own 10 s exit is what tells this from the namespace dying.
      expect(waited).toBeGreaterThanOrEqual(4500);
      expect(waited).toBeLessThan(9000);
    },
    TEST_TIMEOUT_MS,
  );

  test(
    "at 512 relays a connection closes at once and a datagram drops, and both recover",
    async () => {
      scene.target.behaviour = (conn, event) => {
        if (event === "end") conn.socket.end();
        else if (conn.bytes[0] === 0x44) answerDnsFrame(conn, Buffer.from("r"));
        else if (conn.bytes.length === 3) conn.socket.write("k");
      };
      const script = `
const net = require("node:net");
const dgram = require("node:dgram");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const total = 600;
let acked = 0;
let closed = 0;
const socks = [];
for (let i = 0; i < total; i += 1) {
  const s = net.connect({ host: "127.0.0.2", port: 443 });
  let wasAcked = false;
  s.on("data", () => { if (!wasAcked) { wasAcked = true; acked += 1; } });
  s.on("close", () => { if (!wasAcked) closed += 1; });
  s.on("error", () => undefined);
  socks.push(s);
  if (i % 20 === 19) await sleep(1);
}
const settleBy = Date.now() + 45000;
while (acked + closed < total && Date.now() < settleBy) await sleep(50);
const u = dgram.createSocket("udp4");
let replies = 0;
u.on("message", () => { replies += 1; });
u.send(Buffer.from("q"), 53, ${JSON.stringify(RESOLVER_IP)});
await sleep(1000);
const repliesAtCap = replies;
for (const s of socks) s.destroy();
const recoverBy = Date.now() + 8000;
while (replies === 0 && Date.now() < recoverBy) {
  u.send(Buffer.from("q"), 53, ${JSON.stringify(RESOLVER_IP)});
  await sleep(200);
}
console.log(JSON.stringify({ acked, closed, repliesAtCap, recovered: replies > 0 }));
process.exit(0);
`;
      const r = await run([...outerBwrap(), ...helperArgs(bunProbe(script))]);
      expect(r.stderr).toBe("");
      expect(JSON.parse(r.stdout)).toEqual({
        acked: 512,
        closed: 88,
        repliesAtCap: 0,
        recovered: true,
      });
    },
    TEST_TIMEOUT_MS,
  );

  test(
    "the child holds none of the listeners",
    async () => {
      const script = `
const fs = require("node:fs");
const listening = new Set();
for (const [file, state] of [["/proc/net/tcp", "0A"], ["/proc/net/udp", "07"]]) {
  for (const line of fs.readFileSync(file, "utf8").trim().split("\\n").slice(1)) {
    const cols = line.trim().split(/\\s+/);
    if (cols[3] === state) listening.add(cols[9]);
  }
}
const held = [];
for (const fd of fs.readdirSync("/proc/self/fd")) {
  let link = "";
  try { link = fs.readlinkSync("/proc/self/fd/" + fd); } catch { continue; }
  const inode = (link.match(/^socket:\\[(\\d+)\\]$/) ?? [])[1];
  if (inode !== undefined && listening.has(inode)) held.push(fd);
}
console.log(JSON.stringify({ listening: listening.size, held }));
`;
      const r = await run([...outerBwrap(), ...helperArgs(bunProbe(script))]);
      // Two listening sockets is the proof the probe looked somewhere the listeners actually are.
      expect(r).toEqual({
        exitCode: 0,
        stdout: JSON.stringify({ listening: 2, held: [] }),
        stderr: "",
      });
    },
    TEST_TIMEOUT_MS,
  );
});
