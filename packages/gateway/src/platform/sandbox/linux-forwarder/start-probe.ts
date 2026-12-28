/** One real start of the whole per-host path, to learn whether this machine can do it. */

import { type ChildProcess, type StdioOptions, spawn } from "node:child_process";
import { closeSync, mkdtempSync, openSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { posix } from "node:path";
import {
  type NetSocketHandlers,
  type NetSocketLike,
  planForwardEntries,
} from "../net-forward-host.ts";
import type { SandboxPolicy } from "../sandbox-policy.ts";
import { HELPER_IN_SANDBOX } from "./layout.ts";
import { innerResolvBind, resolvConfTarget } from "./name-files.ts";
import { type ForwarderSession, openForwarderSession } from "./session.ts";

const START_PROBE_TIMEOUT_MS = 10_000;
const START_PROBE_HOST = "nimbus-start-probe.invalid";
const START_PROBE_PORT = 443;
const START_PROBE_REPLY = new Uint8Array([0x4b]); // "K", which `--connect-probe` waits for
/**
 * Never dialed: the probe's `connect` answers by itself. Passes the first-party address rule.
 * The literal is deliberate (Sonar S1313): it must be a public address for that rule to pass.
 */
const START_PROBE_ANSWER = "1.1.1.1";

/** Answers the probe's one request with the reply it waits for, with no network at all. */
export function startProbeConnect(): Promise<NetSocketLike> {
  let handlers: NetSocketHandlers | null = null;
  return Promise.resolve<NetSocketLike>({
    write(data) {
      handlers?.data(START_PROBE_REPLY);
      return data.length;
    },
    shutdownWrite: () => undefined,
    close: () => undefined,
    pause: () => undefined,
    resume: () => undefined,
    setHandlers(next) {
      handlers = next;
    },
  });
}

export type StartProbeOpts = {
  bwrapPath: string;
  helperPath: string;
  seccompPath: string;
  /** The same inner flags a real spawn gets, for the probe's policy and cwd. */
  buildInnerFlags: (policy: SandboxPolicy, cwd: string) => string[];
  timeoutMs?: number;
  /** Where the probe's working directory goes. Overridden in a test. */
  tempRoot?: string;
};

export type StartProbeResult = {
  /** Null when the start worked, else why not. */
  failure: string | null;
  /** The start did not finish. Says nothing about the machine beyond this moment, so ask again. */
  timedOut: boolean;
};

const failedStart = (failure: string): StartProbeResult => ({ failure, timedOut: false });

function waitForStart(child: ChildProcess, timeoutMs: number): Promise<StartProbeResult> {
  return new Promise((resolve) => {
    let stderr = "";
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      resolve({ failure: `it did not finish within ${String(timeoutMs)} ms`, timedOut: true });
    }, timeoutMs);
    child.stderr?.on("data", (chunk: Buffer) => {
      stderr += chunk.toString();
    });
    child.once("error", (e) => {
      clearTimeout(timer);
      resolve(failedStart(e.message));
    });
    child.once("close", (code, signal) => {
      clearTimeout(timer);
      if (code === 0) {
        resolve({ failure: null, timedOut: false });
        return;
      }
      const how = signal === null ? `exit ${String(code)}` : `signal ${signal}`;
      const said = stderr.trim();
      resolve(failedStart(said === "" ? how : `${how}: ${said}`));
    });
  });
}

/**
 * One real start of the whole path: outer `bwrap`, launcher, forwarder, inner `bwrap` under the real
 * seccomp filter, and a child that sends a byte through the forwarder to a real forward host and gets
 * the answer. So a dead forwarder fails here, as well as one that failed its lockdown. Bounded: a
 * start that hangs is killed and reported. Never rejects: a failure of any step is a refusal, and a
 * rejection here would fail the gateway's boot.
 */
export async function runForwarderStartProbe(opts: StartProbeOpts): Promise<StartProbeResult> {
  const policy: SandboxPolicy = {
    id: "forwarder-start-probe",
    permissions: {
      network: [`${START_PROBE_HOST}:${String(START_PROBE_PORT)}`],
      filesystem: { read: [], write: [] },
    },
    firstPartyPolicy: true,
  };
  let session: ForwarderSession | null = null;
  let cwd: string | null = null;
  try {
    cwd = mkdtempSync(posix.join(opts.tempRoot ?? tmpdir(), "nimbus-forwarder-probe-"));
    const entries = planForwardEntries(policy);
    const address = entries[0]?.loopbackIp ?? "";
    const target = resolvConfTarget();
    session = openForwarderSession({
      policy,
      cwd,
      helperPath: opts.helperPath,
      entries,
      resolvConfTarget: target,
      innerArgv: [
        opts.bwrapPath,
        ...opts.buildInnerFlags(policy, cwd),
        ...innerResolvBind(target),
        "--ro-bind",
        HELPER_IN_SANDBOX,
        HELPER_IN_SANDBOX,
        "--seccomp",
        "3",
        HELPER_IN_SANDBOX,
        "--connect-probe",
        `${address}:${String(START_PROBE_PORT)}`,
      ],
      resolve: () => Promise.resolve([START_PROBE_ANSWER]),
      connect: startProbeConnect,
      log: () => undefined,
    });
    const fd = openSync(opts.seccompPath, "r");
    try {
      const stdio: StdioOptions = ["ignore", "ignore", "pipe", fd];
      // windows-console-ok: Linux-only module.
      const child = spawn(opts.bwrapPath, session.argv, { env: {}, stdio });
      return await waitForStart(child, opts.timeoutMs ?? START_PROBE_TIMEOUT_MS);
    } finally {
      closeSync(fd);
    }
  } catch (e) {
    return failedStart(e instanceof Error ? e.message : String(e));
  } finally {
    session?.close();
    if (cwd !== null) rmSync(cwd, { recursive: true, force: true });
  }
}
