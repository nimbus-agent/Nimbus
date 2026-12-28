/**
 * The real `runSandboxWrapper`, with a stand-in runner that spawns its child unconfined, for
 * `network-observation-writer.test.ts`'s signal case. The stand-in reports one used connection
 * through the spawn's observer at process exit, as the Linux forwarder's session close does, and
 * its child writes `argv[2]`
 * ("absent" when the observation variables did not reach it) once it is running. With `argv[3]`
 * `stay` the child keeps running until the wrapper is stopped; with `refuse` the stand-in throws
 * from `spawn`, as a refused policy does; with `error` it spawns a command that does not exist, so
 * the child emits `error` and never `spawn`; otherwise the child exits at once.
 *
 * With `poll` the stand-in is a Windows runner and the wrapper gets a fake connection source and a
 * fake resolver through its test-only deps: the source reports its connections only once the child
 * has exited, so they reach the final file only if the wrapper stops the poller (its last poll)
 * before `process.exit` closes the writer. The resolver appends each name it is asked for to
 * `<ready>.resolved`, and in `poll` with a declared host the child stays until that file exists, so
 * the poller has started and asked before the child is gone.
 *
 * With `poll-fail` the source fails to open; with `poll-load-fail` loading the platform's opener
 * throws, as a failed dynamic import would; with `poll-start-fail` the source opens but starting the
 * poller throws, and the source's `close` writes `<ready>.closed`.
 *
 * The stand-in's `spawn` writes to `<ready>.signals` the stop signals that already have a handler.
 *
 * With `exit-first` (alone or as `poll-exit-first`) the child's `spawn` event is never delivered, as
 * when Bun queues a fast child's `exit` ahead of its `spawn`: the run must still be counted.
 *
 * Test-only: it confines nothing and must never be reachable from production code.
 */
import { type ChildProcess, spawn } from "node:child_process";
import { appendFileSync, writeFileSync } from "node:fs";
import type { ConnectionSource } from "../../src/platform/sandbox/observe/types.ts";
import {
  SANDBOX_OBSERVATION_FILE_ENV,
  SANDBOX_OBSERVATION_LABEL_ENV,
  SANDBOX_POLICY_ENV,
} from "../../src/platform/sandbox/sandbox-policy.ts";
import type {
  SandboxRunner,
  SandboxSpawnOptions,
} from "../../src/platform/sandbox/sandbox-runner.ts";
import {
  runSandboxWrapper,
  type SandboxWrapperDeps,
} from "../../src/platform/sandbox/sandbox-wrapper.ts";

const ready = process.argv[2];
const mode = process.argv[3];
const stay = mode === "stay";
const exitFirst = mode === "exit-first" || mode === "poll-exit-first";
/** With `argv[4]` `observed` the stand-in says the child runs behind a forwarder, as Linux would. */
const observed = process.argv[4] === "observed";
const polled =
  mode === "poll" ||
  mode === "poll-exit-first" ||
  mode === "poll-fail" ||
  mode === "poll-load-fail" ||
  mode === "poll-start-fail";
if (ready === undefined) throw new Error("usage: sandbox-wrapper-observed.ts <ready-file>");

const policy = JSON.parse(process.env[SANDBOX_POLICY_ENV] ?? "null") as {
  permissions: { network: string[] };
} | null;
const declaresHost = (policy?.permissions.network.length ?? 0) > 0;

/** Stays until the resolver has been asked (or 20 s have passed), then exits. */
const exitOnceResolved = [
  "const deadline = Date.now() + 20_000;",
  'setInterval(() => { if (fs.existsSync(ready + ".resolved") || Date.now() > deadline) process.exit(0); }, 20);',
].join("\n");

function childEnd(): string {
  if (stay) return "setInterval(() => {}, 1000);";
  return mode === "poll" && declaresHost ? exitOnceResolved : "process.exit(0);";
}

/** The child's code. Its one argument is the ready file. */
const childScript = [
  'const fs = require("fs");',
  "const ready = process.argv[1];",
  `const seen = [${JSON.stringify(SANDBOX_OBSERVATION_FILE_ENV)}, ${JSON.stringify(SANDBOX_OBSERVATION_LABEL_ENV)}].some((k) => k in process.env);`,
  'fs.writeFileSync(ready, seen ? "present" : "absent");',
  childEnd(),
].join("\n");

/** Set by the stand-in's own exit listener, which runs before the wrapper's. */
let childExited = false;
let childPid = 0;

/** Swallows the child's `spawn` event, so the wrapper sees only its `exit`. */
function dropSpawnEvent(child: ChildProcess): void {
  const emit = child.emit.bind(child);
  child.emit = ((event: string | symbol, ...args: unknown[]) =>
    event === "spawn" ? false : emit(event, ...args)) as ChildProcess["emit"];
}

const standIn: SandboxRunner = {
  platform: polled ? "win32" : "linux",
  spawn(cmd: string, args: string[], opts: SandboxSpawnOptions): ChildProcess {
    const handled = (["SIGTERM", "SIGINT", "SIGHUP"] as const).filter(
      (s) => process.listenerCount(s) > 0,
    );
    writeFileSync(`${ready}.signals`, handled.join(","));
    if (mode === "refuse") throw new Error("the policy was refused");
    const command = mode === "error" ? `${cmd}-does-not-exist` : cmd;
    const child = spawn(command, args, {
      env: opts.env,
      cwd: opts.cwd,
      stdio: "ignore",
      windowsHide: true,
    });
    child.once("exit", () => {
      childExited = true;
    });
    childPid = child.pid ?? 0;
    if (exitFirst) dropSpawnEvent(child);
    if (polled) return child;
    // Reported from an exit listener registered here, inside `spawn`, exactly as the forwarder
    // session reports a relay still open when it closes: the wrapper's writer must close after it.
    process.once("exit", () => {
      opts.observer?.used("api.github.com", 443);
      child.kill("SIGKILL");
    });
    if (observed) opts.observer?.markObserved();
    return child;
  },
  isFullyActive: () => true,
  degradedReason: () => null,
  canConfine: () => null,
};

/** Nothing until the child has exited; then a declared host, an undeclared address and loopback. */
const fakeSource: ConnectionSource = {
  poll: () =>
    childExited
      ? [
          { pid: childPid, localPort: 50_001, remoteIp: "140.82.112.5", remotePort: 443 },
          { pid: childPid, localPort: 50_002, remoteIp: "203.0.113.7", remotePort: 443 },
          { pid: childPid, localPort: 50_003, remoteIp: "127.0.0.1", remotePort: 9000 },
        ]
      : [],
  close: () => {
    if (mode === "poll-start-fail") appendFileSync(`${ready}.closed`, "closed\n");
  },
};

const pollDeps: SandboxWrapperDeps = {
  openConnectionSource: () =>
    mode === "poll-fail" ? { error: "the connection table cannot be read" } : fakeSource,
  resolveHost: (host) => {
    appendFileSync(`${ready}.resolved`, `${host}\n`);
    return Promise.resolve(host === "api.github.com" ? ["140.82.112.5"] : []);
  },
  pollPeriodMs: 20,
  ...(mode === "poll-start-fail"
    ? {
        startPoller: () => {
          throw new Error("the poller did not start");
        },
      }
    : {}),
};

/** No injected opener: the wrapper must load one, and the load throws. */
const loadFailDeps: SandboxWrapperDeps = {
  loadConnectionSourceOpener: () => Promise.reject(new Error("the source module did not load")),
};

await runSandboxWrapper([process.execPath, "-e", childScript, ready], {
  createRunner: () => Promise.resolve(standIn),
  ...(mode === "poll-load-fail" ? loadFailDeps : polled ? pollDeps : {}),
});
