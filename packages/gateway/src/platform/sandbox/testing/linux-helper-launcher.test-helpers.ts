import { afterEach, beforeEach } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { createServer, type Server, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";

/**
 * The launcher and forwarder against the REAL binary, inside a real `bwrap` namespace, relaying to a
 * real unix socket. Skipped unless the binary is built and `bwrap` can create a namespace here.
 * CI's helper step sets NIMBUS_REQUIRE_SANDBOX_HELPER, which turns that skip into a failure.
 */
export const HELPER_DIR = join(import.meta.dir, "../../../../src-native/sandbox-helper");
export const HELPER = join(HELPER_DIR, "nimbus-sandbox-helper");
export const BWRAP = "/usr/bin/bwrap";
export const ENV = "/usr/bin/env";
export const IS_LINUX = process.platform === "linux";
export const REQUIRED = process.env["NIMBUS_REQUIRE_SANDBOX_HELPER"] === "1";
/** `bwrap` run by real root keeps every capability, whatever `--cap-add` names. */
export const IS_ROOT = process.getuid?.() === 0;

export const TEST_TIMEOUT_MS = 60_000;
export const SIGCHLD_IGNORED_BIT = 1n << 16n;

export const LISTEN_443 = "127.0.0.2:443:7";
export const RESOLVER_IP = "127.0.0.53";
const KEPT_CAPS = ["CAP_NET_BIND_SERVICE", "CAP_SETPCAP", "CAP_SETFCAP"];

/** A namespace like the wrapper's: new user, net and pid, uid 0, and the three kept capabilities. */
export function outerBwrap(
  opts: { extraCaps?: readonly string[]; pidNamespace?: boolean } = {},
): string[] {
  const argv = [BWRAP, "--unshare-user", "--unshare-net", "--uid", "0", "--gid", "0"];
  for (const cap of [...KEPT_CAPS, ...(opts.extraCaps ?? [])]) argv.push("--cap-add", cap);
  argv.push("--ro-bind", "/", "/", "--dev", "/dev");
  // Without a pid namespace the bind of `/` already carries the host's /proc.
  if (opts.pidNamespace !== false) argv.push("--unshare-pid", "--proc", "/proc");
  argv.push("--die-with-parent");
  return argv;
}

export function bunProbe(script: string): string[] {
  return [process.execPath, "--no-env-file", "-e", script];
}

export function bwrapUsable(): boolean {
  if (!IS_LINUX || !existsSync(BWRAP)) return false;
  // windows-console-ok: this suite runs only on Linux, where the flag is ignored.
  const r = spawnSync(BWRAP, [...outerBwrap().slice(1), "/bin/true"], { encoding: "utf8" });
  return r.status === 0;
}

export function helperBuilt(): boolean {
  if (!IS_LINUX || !existsSync(HELPER)) return false;
  // windows-console-ok: this suite runs only on Linux, where the flag is ignored.
  const r = spawnSync(HELPER, ["--check"], { encoding: "utf8" });
  return r.status === 0 && r.stdout === "OK\n";
}

export type Ran = { exitCode: number; stdout: string; stderr: string };

/** Async: the target lives in THIS process, so a synchronous spawn would starve it. */
export async function run(argv: readonly string[]): Promise<Ran> {
  // windows-console-ok: this suite runs only on Linux, where the flag is ignored.
  const proc = Bun.spawn([...argv], {
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
    timeout: TEST_TIMEOUT_MS - 5000,
  });
  // Reading stdout to its end is itself a check: anything still holding the pipe hangs here.
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  return { exitCode, stdout: stdout.trim(), stderr: stderr.trim() };
}

type TargetConn = {
  socket: Socket;
  bytes: Buffer;
  openedAtMs: number;
  endedAtMs: number | null;
};
type TargetEvent = "data" | "end";

/** Stands in for the wrapper: records each unix connection, and answers as a test says to. */
export class Target {
  readonly conns: TargetConn[] = [];
  behaviour: (conn: TargetConn, event: TargetEvent) => void = () => undefined;
  private server: Server | null = null;

  listen(path: string): Promise<void> {
    return new Promise((resolve, reject) => {
      const server = createServer({ allowHalfOpen: true }, (socket) => {
        const conn: TargetConn = {
          socket,
          bytes: Buffer.alloc(0),
          openedAtMs: Date.now(),
          endedAtMs: null,
        };
        this.conns.push(conn);
        socket.on("data", (chunk) => {
          conn.bytes = Buffer.concat([conn.bytes, Buffer.from(chunk)]);
          this.behaviour(conn, "data");
        });
        socket.on("end", () => {
          conn.endedAtMs = Date.now();
          this.behaviour(conn, "end");
        });
        socket.on("error", () => undefined);
      });
      server.once("error", reject);
      server.listen(path, () => resolve());
      this.server = server;
    });
  }

  close(): void {
    for (const conn of this.conns) conn.socket.destroy();
    this.server?.close();
  }
}

/** Answers a complete `D` frame with `reply`, framed the way the wrapper frames one. */
export function answerDnsFrame(conn: TargetConn, reply: Buffer): void {
  const { bytes } = conn;
  if (bytes.length < 5) return;
  const length = bytes.readUInt16BE(3);
  if (bytes.length < 5 + length) return;
  const header = Buffer.alloc(2);
  header.writeUInt16BE(reply.length);
  conn.socket.end(Buffer.concat([header, reply]));
}

export const CONNECT_AND_HALF_CLOSE = `
const net = require("node:net");
const s = net.connect({ host: "127.0.0.2", port: 443, allowHalfOpen: true });
let got = "";
s.on("data", (d) => { got += d; });
s.on("end", () => { console.log(JSON.stringify({ got })); process.exit(0); });
s.on("connect", () => s.end("hello"));
s.on("error", (e) => { console.log(JSON.stringify({ error: e.code })); process.exit(1); });
`;

/** The forwarder is the probe's only child, since the launcher became the probe at exec. */
export const FIND_FORWARDER = `
const fs = require("node:fs");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const statusOf = (pid) => { try { return fs.readFileSync("/proc/" + pid + "/status", "utf8"); } catch { return ""; } };
const field = (status, name) => (status.match(new RegExp("^" + name + ":\\\\s*(.+)$", "m")) ?? [])[1];
function children() {
  return fs.readdirSync("/proc").filter((d) => /^\\d+$/.test(d) && field(statusOf(d), "PPid") === String(process.pid));
}
/** Relative to the probe, since a container runtime's own filter is inherited by everything here. */
const filtersAbove = (pid) => Number(field(statusOf(pid), "Seccomp_filters")) - Number(field(statusOf("self"), "Seccomp_filters"));
async function forwarder() {
  let found;
  for (let i = 0; i < 40; i += 1) {
    found = children()[0];
    if (found !== undefined && filtersAbove(found) === 1) return found;
    await sleep(50);
  }
  return found;
}
`;

export const ready = helperBuilt() && bwrapUsable();

/** The state and hooks each file's "nimbus-sandbox-helper under bwrap" block starts with. Call it once, first in the block. */
export function setupHelperUnderBwrap() {
  let dir = "";

  let socketPath = "";

  let target: Target;

  beforeEach(async () => {
    dir = mkdtempSync(join(tmpdir(), "nh-"));
    socketPath = join(dir, "s");
    target = new Target();
    await target.listen(socketPath);
  });

  afterEach(() => {
    target.close();
    rmSync(dir, { recursive: true, force: true });
  });

  function helperArgs(
    child: readonly string[],
    listen: readonly string[] = [LISTEN_443],
  ): string[] {
    const args = [HELPER, "--socket", socketPath];
    for (const entry of listen) args.push("--listen", entry);
    args.push("--dns", RESOLVER_IP, "--", ...child);
    return args;
  }

  return {
    get dir() {
      return dir;
    },
    get socketPath() {
      return socketPath;
    },
    get target() {
      return target;
    },
    helperArgs,
  };
}
