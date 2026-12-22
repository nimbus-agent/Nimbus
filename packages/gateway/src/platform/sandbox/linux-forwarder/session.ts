/** One spawn's forwarder: the files, the host and the argv, and their removal. */

import { rmSync, writeFileSync } from "node:fs";
import { posix } from "node:path";
import {
  connectTcp,
  type ForwardEntry,
  type ForwardHostOptions,
  type NetSocketLike,
  resolveOnHost,
  startForwardHost,
} from "../net-forward-host.ts";
import type { SandboxPolicy } from "../sandbox-policy.ts";
import { createForwarderDir } from "./forwarder-dir.ts";
import { SOCKET_NAME } from "./layout.ts";
import { renderHostsFile, renderResolvConf } from "./name-files.ts";
import { buildForwarderArgv, forwarderPathRefusal } from "./outer-view.ts";

const HOSTS_NAME = "hosts";
const RESOLV_NAME = "resolv.conf";

export type ForwarderSession = {
  argv: string[];
  /** Removes the directory and stops the host. Safe to call more than once. */
  close(): void;
};

export type ForwarderSessionOpts = {
  policy: SandboxPolicy;
  cwd: string;
  helperPath: string;
  entries: readonly ForwardEntry[];
  innerArgv: readonly string[];
  resolvConfTarget: string;
  log?: (line: string) => void;
  resolve?: (host: string) => Promise<string[]>;
  connect?: (ip: string, port: number) => Promise<NetSocketLike>;
  /** Passed to the host unchanged: the observation seam, a second consumer of its events. */
  onConnectionClosed?: ForwardHostOptions["onConnectionClosed"];
  onRefusedName?: ForwardHostOptions["onRefusedName"];
};

function stderrLine(line: string): void {
  process.stderr.write(`${line}\n`);
}

/**
 * Writes the files, starts the host and builds the argv. Everything it made is gone if any step
 * throws. The host keeps the process's event loop only through its socket, so the caller must close
 * this when the child exits and must not wait for a pending dial.
 */
export function openForwarderSession(opts: ForwarderSessionOpts): ForwarderSession {
  // First, so that a policy this view refuses says why, and not that no directory could hold a socket.
  const refusal = forwarderPathRefusal(opts.policy, { cwd: opts.cwd });
  if (refusal !== null) throw new Error(refusal);
  const { read, write } = opts.policy.permissions.filesystem;
  const dir = createForwarderDir([...read, ...write, opts.cwd]);
  let host: { close(): void } | null = null;
  let closed = false;
  const close = (): void => {
    if (closed) return;
    closed = true;
    process.removeListener("exit", close);
    host?.close();
    rmSync(dir, { recursive: true, force: true });
  };
  try {
    const hostsFile = posix.join(dir, HOSTS_NAME);
    const resolvFile = posix.join(dir, RESOLV_NAME);
    writeFileSync(hostsFile, renderHostsFile(opts.entries), { mode: 0o644 });
    writeFileSync(resolvFile, renderResolvConf(), { mode: 0o644 });
    const argv = buildForwarderArgv(opts.policy, {
      cwd: opts.cwd,
      helperPath: opts.helperPath,
      socketDir: dir,
      hostsFile,
      resolvFile,
      resolvConfTarget: opts.resolvConfTarget,
      entries: opts.entries,
      innerArgv: opts.innerArgv,
    });
    host = startForwardHost({
      socketPath: posix.join(dir, SOCKET_NAME),
      entries: opts.entries,
      wildcards: opts.policy.firstPartyWildcardHosts ?? [],
      resolve: opts.resolve ?? resolveOnHost,
      connect: opts.connect ?? connectTcp,
      log: opts.log ?? stderrLine,
      ...(opts.onConnectionClosed === undefined
        ? {}
        : { onConnectionClosed: opts.onConnectionClosed }),
      ...(opts.onRefusedName === undefined ? {} : { onRefusedName: opts.onRefusedName }),
    });
    // `process.exit` runs this; a signal the wrapper handles reaches it through `process.exit` too.
    process.once("exit", close);
    return { argv, close };
  } catch (e) {
    close();
    throw e;
  }
}
