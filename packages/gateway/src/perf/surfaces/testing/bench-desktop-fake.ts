/**
 * Test helper for the desktop benches: a `Bun.spawn` stand-in whose stdout writes `chunks` (one
 * read each) and, when `exitCode` is given, exits after them instead of waiting to be killed.
 */
import type { SpawnAndTimeOptions } from "../../process-spawn-bench.ts";

export interface FakeCall {
  readonly cmd: string[];
  readonly env: Record<string, string | undefined> | undefined;
}

export function fakeAppSpawn(chunks: readonly string[], exitCode?: number) {
  const calls: FakeCall[] = [];
  const spawn = ((cmd: string[], opts: { env?: Record<string, string | undefined> }) => {
    calls.push({ cmd, env: opts.env });
    let resolveExit!: (code: number) => void;
    const exited = new Promise<number>((r) => {
      resolveExit = r;
    });
    const enc = new TextEncoder();
    const stdout = new ReadableStream<Uint8Array>({
      async start(controller) {
        for (const c of chunks) {
          await Promise.resolve(); // NOSONAR S9382: the fake emits its chunks in order, one microtask apart, like the real stream
          controller.enqueue(enc.encode(c));
        }
        if (exitCode !== undefined) {
          controller.close();
          resolveExit(exitCode);
          return;
        }
        // A killed app's output ends with it.
        void exited.then(() => {
          try {
            controller.close();
          } catch {
            /* already closed */
          }
        });
      },
    });
    const stderr = new ReadableStream<Uint8Array>({
      start(controller) {
        void exited.then(() => controller.close());
      },
    });
    return {
      stdout,
      stderr,
      exited,
      kill: () => resolveExit(143),
    };
  }) as unknown as NonNullable<SpawnAndTimeOptions["spawn"]>;
  return { spawn, calls };
}
