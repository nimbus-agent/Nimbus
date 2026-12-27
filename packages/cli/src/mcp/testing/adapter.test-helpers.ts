/** Fake gateway clients, tool lookups and output capture shared by the adapter test files. */

import {
  type AdapterDeps,
  type ConnectionEnv,
  GatewayUnavailableError,
  type IpcCallable,
  TOOL_SPECS,
} from "../adapter.ts";

// Accepts a non-generic handler and adapts it to IpcCallable's generic `call<T>` signature.
// (A bare `async () => null` is not assignable to `<T>() => Promise<T>`, so wrap + cast here.)
export function fakeClient(
  handler: (method: string, params?: unknown) => Promise<unknown>,
): IpcCallable {
  return {
    call: <T>(method: string, params?: unknown): Promise<T> =>
      handler(method, params) as Promise<T>,
    disconnect: async () => {},
  };
}

/**
 * Replaces `process.stderr.write` / `process.stdout.write` with recording stubs for the duration
 * of the callback, restoring the originals in a `finally` even if the callback throws. Chosen
 * over `mock.module` (which contaminates the combined `bun test packages/cli/src` run on CI
 * Linux) and over threading a writer through `ConnectionEnv`/`AdapterDeps` (neither has a seam for
 * one today, and the only caller of `session.declareKind` is this one block).
 */
export async function captureStdio<T>(fn: () => Promise<T>): Promise<{
  result: T;
  stderr: string[];
  stdout: string[];
}> {
  const stderr: string[] = [];
  const stdout: string[] = [];
  const origErr = process.stderr.write;
  const origOut = process.stdout.write;
  process.stderr.write = ((chunk: string | Uint8Array) => {
    stderr.push(String(chunk));
    return true;
  }) as typeof process.stderr.write;
  process.stdout.write = ((chunk: string | Uint8Array) => {
    stdout.push(String(chunk));
    return true;
  }) as typeof process.stdout.write;
  try {
    const result = await fn();
    return { result, stderr, stdout };
  } finally {
    process.stderr.write = origErr;
    process.stdout.write = origOut;
  }
}

export type RecordedCall = { method: string; params?: unknown };

export function recordingDeps(opts: { result?: unknown; fail?: "down" | "drop" }): {
  deps: AdapterDeps;
  calls: RecordedCall[];
} {
  const calls: RecordedCall[] = [];
  const client: IpcCallable = {
    async call<T>(method: string, params?: unknown): Promise<T> {
      calls.push({ method, params });
      if (opts.fail === "drop") {
        throw new Error("IPC connection closed");
      }
      return opts.result as T;
    },
    disconnect: async () => {},
  };
  const deps: AdapterDeps = {
    getClient: async () => {
      if (opts.fail === "down") {
        throw new GatewayUnavailableError();
      }
      return client;
    },
  };
  return { deps, calls };
}

export function spec(name: string) {
  const s = TOOL_SPECS.find((t) => t.name === name);
  if (s === undefined) {
    throw new Error(`no tool spec ${name}`);
  }
  return s;
}

export function envFor(raw: IpcCallable): ConnectionEnv {
  return {
    readState: () => Promise.resolve({ socketPath: "unused-by-the-fake" }),
    connect: () => Promise.resolve(raw),
  };
}

/** The text of the first content block of an MCP tool result, failing loudly on any other shape. */
export function firstText(result: unknown): string {
  const content = (result as { content?: unknown }).content;
  if (!Array.isArray(content)) {
    throw new Error(`tool result has no content array: ${JSON.stringify(result)}`);
  }
  const block = content[0] as { type?: unknown; text?: unknown } | undefined;
  if (block?.type !== "text" || typeof block.text !== "string") {
    throw new Error(`first content block is not text: ${JSON.stringify(block)}`);
  }
  return block.text;
}

/** Record `process.stderr` writes for the duration of `fn` (restored in `finally`). */
export async function captureStderr<T>(
  fn: () => Promise<T>,
): Promise<{ result: T; stderr: string }> {
  const chunks: string[] = [];
  const original = process.stderr.write;
  process.stderr.write = ((chunk: string | Uint8Array): boolean => {
    chunks.push(String(chunk));
    return true;
  }) as typeof process.stderr.write;
  try {
    const result = await fn();
    return { result, stderr: chunks.join("") };
  } finally {
    process.stderr.write = original;
  }
}
