import { spawn } from "node:child_process";
import * as hs from "./handshake-process.ts";
import { HANDSHAKE_TIMEOUT_MS } from "./handshake-protocol.ts";

/** The role entry: real stdio, spawn, fs and signals. Every decision is in handshake-process.ts. */
export async function runHandshakeRole(args: readonly string[]): Promise<never> {
  const code = await hs.runHandshakeProcess(args, {
    env: { ...process.env },
    spawn,
    parentIn: process.stdin,
    parentOut: process.stdout,
    onStopSignal: (cb) => hs.registerStopSignals(process.platform, (s, h) => process.on(s, h), cb),
    writeReasonFile: hs.writeReasonFileToDisk,
    stderr: (line) => process.stderr.write(`${line}\n`),
    timeoutMs: HANDSHAKE_TIMEOUT_MS,
    stopBounds: { eofGraceMs: 5_000, termGraceMs: 2_000, signalGraceMs: 1_500 },
  });
  process.exit(code);
}
