/** Runs the test command under the time and silence limits, passing its output through. */

import { mkdir, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { writeAll } from "../../lib/write-all.ts";

/** When a running attempt is killed: the wall-clock cap, and optionally a silence limit. */
export interface Limits {
  readonly capSeconds: number;
  readonly silenceSeconds: number | undefined;
}
const EXIT_TIMEOUT = 124;
const KILL_GRACE_MS = 10_000;
const DRAIN_GRACE_MS = 10_000;
const WATCH_INTERVAL_MS = 1_000;

/**
 * Why a running attempt must be killed now, if it must: `cap` once it has run `capSeconds`,
 * `silence` once it has printed nothing for `silenceSeconds`. The cap is checked first, so an
 * attempt that is both over the cap and silent reports the cap.
 */
export function killReason(
  elapsedMs: number,
  silentMs: number,
  limits: Limits,
): "cap" | "silence" | undefined {
  if (elapsedMs >= limits.capSeconds * 1000) return "cap";
  if (limits.silenceSeconds !== undefined && silentMs >= limits.silenceSeconds * 1000) {
    return "silence";
  }
  return undefined;
}

/**
 * Spawns the command, streams its output to ours, and kills it when `killReason` says so (exit
 * 124, like coreutils `timeout`, which the macOS runner lacks). After the child exits, its pipes
 * get a short grace to drain and are then abandoned: a killed `bun test` can leave a worker holding
 * them open, and waiting on that would turn a timeout back into a hang.
 */
export async function spawnWithLimits(
  argv: readonly string[],
  limits: Limits,
  logPath: string,
): Promise<{ code: number; output: string }> {
  const child = Bun.spawn([...argv], { stdin: "inherit", stdout: "pipe", stderr: "pipe" });
  const startedAt = Date.now();
  let lastOutputAt = startedAt;
  const chunks: string[] = [];
  // Structural: Bun's global reader type and node:stream/web's differ, and only cancel() is needed.
  const readers: { cancel: () => Promise<void> }[] = [];
  const pump = async (stream: ReadableStream<Uint8Array>): Promise<void> => {
    const reader = stream.getReader();
    readers.push(reader);
    const decoder = new TextDecoder();
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      lastOutputAt = Date.now();
      writeAll(value);
      lastOutputAt = Date.now(); // a slow reader of ours is not a silent test run
      chunks.push(decoder.decode(value, { stream: true }));
    }
  };
  const pumps = Promise.all([pump(child.stdout), pump(child.stderr)]).catch(() => undefined);
  let killedFor: "cap" | "silence" | undefined;
  const watch = setInterval(() => {
    const now = Date.now();
    killedFor ??= killReason(now - startedAt, now - lastOutputAt, limits);
    if (killedFor === undefined) return;
    clearInterval(watch);
    child.kill("SIGTERM");
    setTimeout(() => child.kill("SIGKILL"), KILL_GRACE_MS).unref();
  }, WATCH_INTERVAL_MS);
  const exitCode = await child.exited;
  clearInterval(watch);
  await Promise.race([pumps, Bun.sleep(DRAIN_GRACE_MS)]);
  for (const r of readers) r.cancel().catch(() => undefined);
  const output = chunks.join("");
  await mkdir(dirname(logPath), { recursive: true }).catch(() => undefined);
  await writeFile(logPath, output).catch(() => undefined);
  if (killedFor !== undefined) {
    const why =
      killedFor === "cap"
        ? `exceeded ${String(limits.capSeconds)}s`
        : `printed nothing for ${String(limits.silenceSeconds)}s`;
    writeAll(`\n[test-with-retry] ${why} — killed (exit ${String(EXIT_TIMEOUT)})\n`);
    return { code: EXIT_TIMEOUT, output };
  }
  return { code: exitCode, output };
}
