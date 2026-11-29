import { describe, expect, it } from "bun:test";
import type { IpcCallable } from "./client-surface.ts";
import { ConnectDeadlineError, withDeadline } from "./connect-deadline.ts";
import { createDeps } from "./connection.ts";
import { GatewayUnavailableError } from "./errors.ts";

/** A client whose every call is pending forever: a gateway that accepts but never answers. */
function hungClient(log: string[]): IpcCallable & { disconnect(): Promise<void> } {
  return {
    call: <T>(method: string): Promise<T> => {
      log.push(method);
      return new Promise<T>(() => {});
    },
    disconnect: () => {
      log.push("disconnect");
      return Promise.resolve();
    },
  } as unknown as IpcCallable & { disconnect(): Promise<void> };
}

const never = new Promise<void>(() => {});

describe("withDeadline", () => {
  it("resolves with the work's value and clears its timer", async () => {
    expect(await withDeadline(Promise.resolve(7), 50, never)).toBe(7);
  });

  it("passes the work's own failure through untouched", async () => {
    const boom = new Error("boom");
    await expect(withDeadline(Promise.reject(boom), 50, never)).rejects.toBe(boom);
  });

  it("times out, and ends at once when the adapter closes", async () => {
    const t = await withDeadline(new Promise<number>(() => {}), 10, never).catch((e: unknown) => e);
    expect(t).toBeInstanceOf(ConnectDeadlineError);
    expect((t as ConnectDeadlineError).reason).toBe("timeout");
    const started = Date.now();
    const c = await withDeadline(new Promise<number>(() => {}), 60_000, Promise.resolve()).catch(
      (e: unknown) => e,
    );
    expect((c as ConnectDeadlineError).reason).toBe("closed");
    expect(Date.now() - started).toBeLessThan(1000);
  });
});

describe("createDeps against a gateway that never answers (P2-26)", () => {
  it("a declareKind with no answer is 'unavailable', releases the socket, and is not retried at once", async () => {
    const log: string[] = [];
    let connects = 0;
    const deps = createDeps({
      readState: () => Promise.resolve({ socketPath: "stub" }),
      connect: () => {
        connects += 1;
        return Promise.resolve(hungClient(log));
      },
      timeoutMs: 30,
    });
    await expect(deps.getClient()).rejects.toBeInstanceOf(GatewayUnavailableError);
    expect(log).toEqual(["session.declareKind", "disconnect"]);
    // Inside the cool-down the next probe fails at once instead of waiting the deadline again.
    await expect(deps.getClient()).rejects.toBeInstanceOf(GatewayUnavailableError);
    expect(connects).toBe(1);
  });

  it("a connect that never completes is 'unavailable', and a late socket is released", async () => {
    let resolveLate: (c: IpcCallable) => void = () => {};
    const log: string[] = [];
    const deps = createDeps({
      readState: () => Promise.resolve({ socketPath: "stub" }),
      connect: () =>
        new Promise<IpcCallable>((resolve) => {
          resolveLate = resolve;
        }),
      timeoutMs: 20,
    });
    await expect(deps.getClient()).rejects.toBeInstanceOf(GatewayUnavailableError);
    resolveLate(hungClient(log));
    await new Promise((r) => setTimeout(r, 10));
    expect(log).toEqual(["disconnect"]);
  });

  it("close() ends a pending connect immediately instead of waiting out the deadline", async () => {
    const log: string[] = [];
    const deps = createDeps({
      readState: () => Promise.resolve({ socketPath: "stub" }),
      connect: () => Promise.resolve(hungClient(log)),
      timeoutMs: 60_000,
    });
    const pending = deps.getClient().catch((e: unknown) => e);
    await new Promise((r) => setTimeout(r, 10));
    const started = Date.now();
    await deps.close?.();
    expect(Date.now() - started).toBeLessThan(2000);
    expect(await pending).toBeInstanceOf(GatewayUnavailableError);
    expect(log).toContain("disconnect");
  });

  it("an answering gateway is unaffected", async () => {
    const calls: string[] = [];
    const client = {
      call: (m: string) => {
        calls.push(m);
        return Promise.resolve({});
      },
      disconnect: () => Promise.resolve(),
    } as unknown as IpcCallable;
    const deps = createDeps({
      readState: () => Promise.resolve({ socketPath: "stub" }),
      connect: () => Promise.resolve(client),
      timeoutMs: 1000,
    });
    await deps.getClient();
    expect(calls).toEqual(["session.declareKind"]);
    expect(deps.agentToolsDisabledReason?.()).toBeUndefined();
  });
});
