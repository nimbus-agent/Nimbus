import { afterAll, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

// ---------------------------------------------------------------------------------------------
// Real OS (Windows)
// ---------------------------------------------------------------------------------------------

const IS_WIN = process.platform === "win32";
const IS_CI = process.env["CI"] === "true";
/** The real run's timings are printed only on request (`NIMBUS_OBSERVE_METRICS=1`). */
const PRINT_METRICS = process.env["NIMBUS_OBSERVE_METRICS"] === "1";
const HELPER =
  process.env["NIMBUS_SANDBOX_HELPER_PATH"] ??
  resolve(import.meta.dir, "../../../../src-native/sandbox-helper-win32/nimbus-sandbox-helper.exe");
const READY = IS_WIN && existsSync(HELPER);
const POLICY_ID = "nimbus.observe-win32-test";
const HOST = "api.github.com";

/** Runs inside the AppContainer (or, with --control, outside it). Imports nothing from the repo. */
const CHILD_SOURCE = `
import { spawn } from "node:child_process";
import { closeSync, openSync, readFileSync } from "node:fs";
import { connect } from "node:net";
import { join } from "node:path";
const role = process.argv.includes("--control") ? "control" : "child";
const wantGrand = process.argv.includes("--grandchild");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
function open() {
  return new Promise((resolve) => {
    const s = connect({ host: ${JSON.stringify(HOST)}, port: 443 });
    const t = setTimeout(() => { s.destroy(); resolve({ ok: false, error: "timeout" }); }, 10000);
    s.once("connect", () => {
      const localPort = s.localPort;
      setTimeout(() => { clearTimeout(t); s.destroy(); resolve({ ok: true, localPort }); }, 1000);
    });
    s.once("error", (e) => { clearTimeout(t); resolve({ ok: false, error: e.message }); });
  });
}
// path.join, not a literal: no backslash has to survive two levels of string escaping.
const SYSTEM32 = join(process.env.SystemRoot ?? "C:/Windows", "System32");
// cmd.exe, then curl.exe: curl is the child's GRANDCHILD and owns the connection. Its output goes to
// FILES: a piped stdio from inside the AppContainer hung (spike 6a). curl is named, not given as a
// full path: from inside the AppContainer, "cmd /c <System32 path>\\curl.exe" answered "Access is
// denied." on a Windows 11 dev machine (2026-11-03) while "cmd /c curl.exe" ran. Unthrottled, the
// request finished in ~40 ms and a 100 ms poll missed it in 9 of 25 runs, so the reply is read at
// 500 B/s (it was 276 bytes on some runs and ~2.4 KB on others: about 0.5 s to 5 s), and curl
// prints the local port it used.
function grandchild() {
  return new Promise((resolve) => {
    const args = ["/d", "/c", "curl.exe", "-sS", "--max-time", "20", "--limit-rate", "500",
      "-o", "NUL", "-w", "%{local_port}", "https://${HOST}/"];
    const outPath = join(process.cwd(), "out", "grandchild-stdout.txt");
    const errPath = join(process.cwd(), "out", "grandchild-stderr.txt");
    const outFd = openSync(outPath, "w");
    const errFd = openSync(errPath, "w");
    const started = Date.now();
    const done = (r) => {
      closeSync(outFd);
      closeSync(errFd);
      resolve({ ...r, ms: Date.now() - started, localPort: Number(readFileSync(outPath, "utf8").trim()),
        stderr: readFileSync(errPath, "utf8").slice(0, 500) });
    };
    let p;
    try {
      p = spawn(join(SYSTEM32, "cmd.exe"), args, {
        stdio: ["ignore", outFd, errFd], windowsHide: true });
    } catch (e) { done({ error: String(e) }); return; }
    p.on("exit", (code) => done({ pid: p.pid, exit: code }));
    p.on("error", (e) => done({ error: e.message }));
  });
}
await sleep(500);
const connections = await Promise.all([open(), open(), open()]);
const grand = wantGrand ? await grandchild() : null;
process.stdout.write(JSON.stringify({ role, pid: process.pid, connections, grand }) + "\\n");
`;

const DRIVER_SOURCE = (childPath: string, workDir: string, grand: boolean) => `
import { spawn } from "node:child_process";
import { createSandboxRunner } from ${JSON.stringify(pathToFileURL(resolve(import.meta.dir, "../index.ts")).href)};
import { profileNameFor } from ${JSON.stringify(pathToFileURL(resolve(import.meta.dir, "../win32-argv.ts")).href)};
import { openWin32ConnectionSource } from ${JSON.stringify(pathToFileURL(resolve(import.meta.dir, "win32-connections.ts")).href)};
const policy = { id: ${JSON.stringify(POLICY_ID)}, permissions: {
  network: ["${HOST}:443"], filesystem: { read: [${JSON.stringify(workDir)}], write: [${JSON.stringify(join(workDir, "out"))}] } } };
const runner = await createSandboxRunner();
const refusal = runner.canConfine(policy);
if (refusal !== null) { console.log(JSON.stringify({ refusal })); process.exit(0); }
const t0 = performance.now();
const source = openWin32ConnectionSource({ profileName: profileNameFor(policy) });
const openMs = performance.now() - t0;
if ("error" in source) { console.log(JSON.stringify({ openError: source.error })); process.exit(0); }
function collect(p) {
  return new Promise((resolve) => {
    let out = ""; let err = "";
    p.stdout.on("data", (d) => { out += String(d); });
    p.stderr.on("data", (d) => { err += String(d); });
    p.on("close", (code) => resolve({ out, err, code }));
    p.on("error", (e) => resolve({ out, err: err + e.message, code: -1 }));
  });
}
const childArgs = [${JSON.stringify(childPath)}${grand ? ', "--grandchild"' : ""}];
const child = runner.spawn(process.execPath, childArgs, {
  policy, env: { ...process.env }, cwd: ${JSON.stringify(workDir)}, stdio: ["ignore", "pipe", "pipe"],
  releaseGrantsOnExit: true,
});
const control = spawn(process.execPath, [${JSON.stringify(childPath)}, "--control"], {
  stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
const seen = new Map();
const pollMs = [];
let pollErrors = 0;
function pass() {
  const s = performance.now();
  try {
    for (const c of source.poll()) seen.set(c.pid + "|" + c.localPort + "|" + c.remoteIp + "|" + c.remotePort, c);
  } catch (e) { pollErrors++; }
  pollMs.push(performance.now() - s);
}
const timer = setInterval(pass, 100);
const kill = setTimeout(() => { child.kill(); control.kill(); }, 45000);
const [c, k] = await Promise.all([collect(child), collect(control)]);
clearInterval(timer);
clearTimeout(kill);
pass();
source.close();
const cpu = process.cpuUsage();
console.log(JSON.stringify({
  openMs, pollMs, pollErrors, rows: [...seen.values()],
  child: { code: c.code, out: c.out, err: c.err.slice(0, 2000) },
  control: { code: k.code, out: k.out, err: k.err.slice(0, 2000) },
  cpuUs: cpu.user + cpu.system,
}));
`;

type Conn = { ok: boolean; localPort?: number; error?: string };
type Report = {
  role: string;
  pid: number;
  connections: Conn[];
  grand: { pid?: number; exit?: number; localPort?: number; ms?: number; error?: string } | null;
};
type DriverAnswer = {
  refusal?: string;
  openError?: string;
  openMs: number;
  pollMs: number[];
  pollErrors: number;
  rows: { pid: number; localPort: number; remoteIp: string; remotePort: number }[];
  child: { code: number | null; out: string; err: string };
  control: { code: number | null; out: string; err: string };
  cpuUs: number;
};

function report(proc: { code: number | null; out: string; err: string }): Report {
  const line = proc.out
    .split(/\r?\n/)
    .filter((l) => l.startsWith("{"))
    .at(-1);
  if (line === undefined) {
    throw new Error(`no report (exit ${proc.code}): ${proc.out}
${proc.err}`);
  }
  return JSON.parse(line) as Report;
}

describe.skipIf(!IS_WIN || (!READY && !IS_CI))("openWin32ConnectionSource (real Windows)", () => {
  if (IS_CI && !READY) {
    test("fails loudly instead of silently skipping when the helper is missing on CI", () => {
      // The reason is the received value, so the CI log says why the premise failed.
      const premiseProblem: string | null = READY
        ? null
        : `win32-connections: CI precondition unmet — helper not found at ${HELPER}. A skip and a ` +
          "pass are indistinguishable in a CI summary; build it with `bun run build:sandbox-helper:win32`.";
      expect(premiseProblem).toBeNull();
    });
    return;
  }

  const work = mkdtempSync(join(tmpdir(), "nimbus-observe-win32-"));
  afterAll(() => {
    rmSync(work, { recursive: true, force: true });
    spawnSync(HELPER, ["--delete-profile", `nimbus-ext-${POLICY_ID}`], { windowsHide: true });
  });

  // The windows-latest runner cannot start any process inside the AppContainer except the child
  // itself (spike 6a, 2026-11-03: spawning System32\curl.exe or cmd.exe from inside it threw EPERM,
  // while the same spawn works on a Windows 11 developer machine). So the grandchild test is skipped
  // on CI (visibly, as a skip), and there the one driver run proves the child and the control only.
  const withGrandchild = !IS_CI;

  /** One driver run, shared by both tests. */
  let run: Promise<{ a: DriverAnswer; child: Report; control: Report }> | undefined;
  function driverRun(): Promise<{ a: DriverAnswer; child: Report; control: Report }> {
    run ??= (async () => {
      const childPath = join(work, "child.mjs");
      writeFileSync(childPath, CHILD_SOURCE);
      // The only directory the child may write: where the grandchild's stderr lands.
      mkdirSync(join(work, "out"));
      const driverDir = mkdtempSync(join(work, "driver-"));
      const driver = join(driverDir, "driver.ts");
      writeFileSync(driver, DRIVER_SOURCE(childPath, work, withGrandchild));
      // The helper path is handed to the driver through ITS env: the runner reads it there, not
      // from this test process's environment.
      const proc = Bun.spawn([process.execPath, "--no-env-file", driver], {
        env: { ...process.env, NIMBUS_SANDBOX_HELPER_PATH: HELPER },
        stdout: "pipe",
        stderr: "pipe",
        windowsHide: true,
        timeout: 90_000,
      });
      const [stdout, stderr] = await Promise.all([
        new Response(proc.stdout).text(),
        new Response(proc.stderr).text(),
        proc.exited,
      ]);
      const line = stdout.trim().split(/\r?\n/).at(-1);
      if (line === undefined || line === "") throw new Error(`driver gave no answer: ${stderr}`);
      const a = JSON.parse(line) as DriverAnswer;
      if (PRINT_METRICS) {
        const sorted = [...a.pollMs].sort((x, y) => x - y);
        console.log(
          JSON.stringify({
            openMs: a.openMs,
            polls: a.pollMs.length,
            pollMsMedian: sorted[Math.floor(sorted.length / 2)],
            pollMsMax: sorted.at(-1),
            driverCpuMs: a.cpuUs / 1000,
            rows: a.rows.length,
            withGrandchild,
          }),
        );
      }
      return { a, child: report(a.child), control: report(a.control) };
    })();
    return run;
  }

  test("finds the sandboxed child's connections and none of the control's", async () => {
    const { a, child, control } = await driverRun();
    expect(a.refusal).toBeUndefined();
    expect(a.openError).toBeUndefined();
    expect(a.pollErrors).toBe(0);

    const childPorts = child.connections.map((x) => x.localPort);
    const controlPorts = control.connections.map((x) => x.localPort);
    // Premise: both really connected, or "found none of the control's" would pass vacuously.
    expect(child.connections.every((x) => x.ok)).toBe(true);
    expect(control.connections.every((x) => x.ok)).toBe(true);

    const attributed = a.rows.filter((r) => r.remotePort === 443);
    for (const port of childPorts) {
      expect(attributed.some((r) => r.localPort === port && r.pid === child.pid)).toBe(true);
    }
    expect(a.rows.filter((r) => controlPorts.includes(r.localPort))).toEqual([]);
    expect(a.rows.some((r) => r.pid === control.pid)).toBe(false);
  }, 120_000);

  test.skipIf(IS_CI)(
    "finds a grandchild's connection through the container SID",
    async () => {
      const { a, child, control } = await driverRun();
      // The whole record on failure: its stderr says why the grandchild could not connect.
      expect(child.grand).toMatchObject({ exit: 0 });
      // curl.exe (under cmd.exe) owns its connection: found by the local port curl reported, owned
      // by a process that is neither the child nor the control.
      const port = child.grand?.localPort;
      expect(port).toBeGreaterThan(0);
      const grand = a.rows.filter((r) => r.remotePort === 443 && r.localPort === port);
      expect(grand.length).toBeGreaterThan(0);
      expect(grand.every((r) => r.pid !== child.pid && r.pid !== control.pid)).toBe(true);
    },
    120_000,
  );
});
