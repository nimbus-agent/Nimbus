import { beforeAll, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  bunProbe,
  bwrapUsable,
  CONNECT_AND_HALF_CLOSE,
  ENV,
  FIND_FORWARDER,
  HELPER,
  helperBuilt,
  IS_LINUX,
  LISTEN_443,
  outerBwrap,
  REQUIRED,
  RESOLVER_IP,
  ready,
  run,
  SIGCHLD_IGNORED_BIT,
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

  describe("SIGCHLD", () => {
    const READ_SIGIGN = ["/bin/grep", "SigIgn", "/proc/self/status"];

    function sigIgn(stdout: string): bigint {
      const hex = stdout.split(/\s+/)[1];
      if (hex === undefined) throw new Error(`no SigIgn in: ${stdout}`);
      return BigInt(`0x${hex}`);
    }

    test(
      "control: env really does hand an ignored SIGCHLD through exec",
      async () => {
        const r = await run([ENV, "--ignore-signal=CHLD", ...READ_SIGIGN]);
        expect(r.exitCode).toBe(0);
        expect(sigIgn(r.stdout) & SIGCHLD_IGNORED_BIT).toBe(SIGCHLD_IGNORED_BIT);
      },
      TEST_TIMEOUT_MS,
    );

    test(
      "an ignored SIGCHLD the launcher inherited does not reach the child",
      async () => {
        const r = await run([
          ...outerBwrap(),
          ENV,
          "--ignore-signal=CHLD",
          ...helperArgs(READ_SIGIGN),
        ]);
        expect(r.exitCode).toBe(0);
        expect(sigIgn(r.stdout) & SIGCHLD_IGNORED_BIT).toBe(0n);
      },
      TEST_TIMEOUT_MS,
    );

    test(
      "the child can spawn and wait for a subprocess",
      async () => {
        const script = `
const { spawnSync } = require("node:child_process");
const r = spawnSync("/bin/sh", ["-c", "exit 9"]);
console.log(JSON.stringify({ status: r.status, error: r.error?.code ?? null }));
`;
        const r = await run([
          ...outerBwrap(),
          ENV,
          "--ignore-signal=CHLD",
          ...helperArgs(bunProbe(script)),
        ]);
        expect(r).toEqual({
          exitCode: 0,
          stdout: JSON.stringify({ status: 9, error: null }),
          stderr: "",
        });
      },
      TEST_TIMEOUT_MS,
    );

    test(
      "an inherited ignored SIGCHLD does not stop the forwarder counting its relays",
      async () => {
        // With SIGCHLD ignored `wait4` never reports a relay, so the count would stay at the cap.
        scene.target.behaviour = (conn, event) => {
          if (event === "end") conn.socket.end();
          else if (conn.bytes.length === 3) conn.socket.write("k");
        };
        const script = `
const net = require("node:net");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const socks = [];
const attempt = () => new Promise((resolve) => {
  const s = net.connect({ host: "127.0.0.2", port: 443 });
  socks.push(s);
  s.on("data", () => resolve(true));
  s.on("close", () => resolve(false));
  s.on("error", () => undefined);
});
const held = [];
for (let i = 0; i < 512; i += 1) held.push(attempt());
const served = (await Promise.all(held)).filter(Boolean).length;
const overCap = await attempt();
for (const s of socks) s.destroy();
let recovered = false;
const recoverBy = Date.now() + 8000;
while (!recovered && Date.now() < recoverBy) {
  await sleep(100);
  recovered = await attempt();
}
console.log(JSON.stringify({ served, overCap, recovered }));
process.exit(0);
`;
        const r = await run([
          ...outerBwrap(),
          ENV,
          "--ignore-signal=CHLD",
          ...helperArgs(bunProbe(script)),
        ]);
        expect(JSON.parse(r.stdout)).toEqual({ served: 512, overCap: false, recovered: true });
      },
      TEST_TIMEOUT_MS,
    );
  });

  describe("shutdown", () => {
    test(
      "the exit code is the child's, and the pipe sees EOF even with a relay still open",
      async () => {
        const script = `
const net = require("node:net");
const s = net.connect({ host: "127.0.0.2", port: 443 });
s.on("connect", () => {
  console.log("up");
  setTimeout(() => process.exit(7), 300);
});
`;
        const r = await run([...outerBwrap(), ...helperArgs(bunProbe(script))]);
        expect(r).toEqual({ exitCode: 7, stdout: "up", stderr: "" });
      },
      TEST_TIMEOUT_MS,
    );

    test(
      "with no pid namespace to end it, the forwarder still dies with the launcher",
      async () => {
        const script = `${FIND_FORWARDER}
const pid = await forwarder();
console.log(JSON.stringify({ pid }));
process.exit(0);
`;
        const r = await run([
          ...outerBwrap({ pidNamespace: false }),
          ...helperArgs(bunProbe(script)),
        ]);
        expect(r.exitCode).toBe(0);
        const { pid } = JSON.parse(r.stdout) as { pid: string };
        expect(pid).toMatch(/^\d+$/);
        const isGone = (): boolean => {
          try {
            // Nothing need reap it here, so an exited forwarder may stay a zombie (Z). While it is
            // being reaped it is dead (X) for a moment.
            return /^State:\s+[ZX]/m.test(readFileSync(`/proc/${pid}/status`, "utf8"));
          } catch {
            return true;
          }
        };
        const deadline = Date.now() + 5000;
        let gone = isGone();
        while (!gone && Date.now() < deadline) {
          await Bun.sleep(50);
          gone = isGone();
        }
        expect(gone).toBe(true);
      },
      TEST_TIMEOUT_MS,
    );

    test(
      "a killed forwarder takes the listeners with it, and nothing falls back to a route",
      async () => {
        const script = `${FIND_FORWARDER}
const net = require("node:net");
const pid = await forwarder();
process.kill(Number(pid), "SIGKILL");
await sleep(200);
const outcome = await new Promise((resolve) => {
  const s = net.connect({ host: "127.0.0.2", port: 443 });
  s.on("connect", () => resolve("connected"));
  s.on("error", (e) => resolve(e.code));
});
console.log(JSON.stringify({ outcome }));
process.exit(0);
`;
        const r = await run([...outerBwrap(), ...helperArgs(bunProbe(script))]);
        expect(r.stdout).toBe(JSON.stringify({ outcome: "ECONNREFUSED" }));
        expect(scene.target.conns).toHaveLength(0);
      },
      TEST_TIMEOUT_MS,
    );

    test(
      "a forwarder stopped and continued keeps relaying, since its poll resumes through the filter",
      async () => {
        scene.target.behaviour = (conn, event) => {
          if (event === "end") conn.socket.end("world");
        };
        const script = `${FIND_FORWARDER}
const pid = Number(await forwarder());
await sleep(200);
process.kill(pid, "SIGSTOP");
await sleep(200);
process.kill(pid, "SIGCONT");
await sleep(200);
${CONNECT_AND_HALF_CLOSE}`;
        const r = await run([...outerBwrap(), ...helperArgs(bunProbe(script))]);
        expect(r).toEqual({ exitCode: 0, stdout: JSON.stringify({ got: "world" }), stderr: "" });
      },
      TEST_TIMEOUT_MS,
    );

    test(
      "a socket path that is gone closes the accepted connection",
      async () => {
        const script = `
const net = require("node:net");
const s = net.connect({ host: "127.0.0.2", port: 443 });
let got = "";
s.on("data", (d) => { got += d; });
s.on("error", () => undefined);
s.on("close", () => { console.log(JSON.stringify({ got })); process.exit(0); });
`;
        const r = await run([
          ...outerBwrap(),
          HELPER,
          "--socket",
          join(scene.dir, "missing"),
          "--listen",
          LISTEN_443,
          "--dns",
          RESOLVER_IP,
          "--",
          ...bunProbe(script),
        ]);
        expect(r).toEqual({ exitCode: 0, stdout: JSON.stringify({ got: "" }), stderr: "" });
      },
      TEST_TIMEOUT_MS,
    );
  });
});
