/**
 * `nimbus mcp-server --stdio` must exit when the editor closes stdin. An open gateway IPC socket
 * keeps the event loop alive, so `runMcpServerStdio` releases the connection through
 * `AdapterDeps.close` once its input ends, and `createDeps().close` disconnects the cached client
 * and any connect still in flight.
 */
import { describe, expect, test } from "bun:test";
import { PassThrough } from "node:stream";

import { type ConnectionEnv, createDeps, type IpcCallable, runMcpServerStdio } from "./adapter.ts";

function countingClient(): { raw: IpcCallable; disconnects: () => number } {
  let n = 0;
  return {
    raw: {
      call: <T>(): Promise<T> => Promise.resolve({} as T),
      disconnect: () => {
        n += 1;
        return Promise.resolve();
      },
    },
    disconnects: () => n,
  };
}

const envFor = (raw: IpcCallable): ConnectionEnv => ({
  readState: () => Promise.resolve({ socketPath: "unused-by-the-fake" }),
  connect: () => Promise.resolve(raw),
});

async function waitFor(pred: () => boolean, ms = 2_000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!pred() && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 10));
  }
}

describe("createDeps().close", () => {
  test("disconnects the cached client, and does nothing when nothing ever connected", async () => {
    const { raw, disconnects } = countingClient();
    const never = createDeps(envFor(raw));
    await never.close?.();
    expect(disconnects()).toBe(0);

    const deps = createDeps(envFor(raw));
    await deps.getClient();
    await deps.close?.();
    expect(disconnects()).toBe(1);
  });

  test("ends a connect still in flight and releases that socket when it lands", async () => {
    const { raw, disconnects } = countingClient();
    let release: (() => void) | undefined;
    const deps = createDeps({
      readState: () => Promise.resolve({ socketPath: "unused-by-the-fake" }),
      connect: () =>
        new Promise<IpcCallable>((resolve) => {
          release = () => resolve(raw);
        }),
    });
    const inFlight = deps.getClient().catch((e: unknown) => e);
    await waitFor(() => release !== undefined);
    // P2-26: close no longer waits for a connect that may never finish; the connect is abandoned
    // (its caller sees "unavailable") and a socket that lands late is released, not leaked.
    await deps.close?.();
    expect(await inFlight).toBeInstanceOf(Error);
    release?.();
    await waitFor(() => disconnects() === 1);
    expect(disconnects()).toBe(1);
  });

  test("a failed connect leaves nothing to release", async () => {
    const deps = createDeps({
      readState: () => Promise.resolve(undefined),
      connect: () => Promise.reject(new Error("never reached")),
    });
    await deps.getClient().catch(() => {});
    await expect(deps.close?.()).resolves.toBeUndefined();
  });
});

describe("runMcpServerStdio", () => {
  test("releases the gateway connection once its input ends", async () => {
    const { raw, disconnects } = countingClient();
    const stdin = new PassThrough();
    const stdout = new PassThrough();
    const saved = {
      stdin: Object.getOwnPropertyDescriptor(process, "stdin"),
      stdout: Object.getOwnPropertyDescriptor(process, "stdout"),
    };
    const swap = (key: "stdin" | "stdout", value: PassThrough): void => {
      Object.defineProperty(process, key, {
        configurable: true,
        enumerable: true,
        writable: true,
        value,
      });
    };
    swap("stdin", stdin);
    swap("stdout", stdout);
    try {
      await runMcpServerStdio(createDeps(envFor(raw)));
    } finally {
      for (const key of ["stdin", "stdout"] as const) {
        const d = saved[key];
        if (d === undefined) Reflect.deleteProperty(process, key);
        else Object.defineProperty(process, key, d);
      }
    }
    expect(disconnects()).toBe(0); // still serving: the connection stays open
    stdin.end(); // the editor went away
    await waitFor(() => disconnects() > 0);
    expect(disconnects()).toBe(1);
  });
});
