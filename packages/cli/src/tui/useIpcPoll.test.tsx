import { describe, expect, test } from "bun:test";
import type { IPCClient } from "@nimbus-dev/client";
import { Text } from "ink";
import { render } from "ink-testing-library";
import React from "react";

import { IpcContext, type IpcContextValue } from "./ipc-context.ts";
import { StubIpcClient } from "./test-helpers/stub-client.ts";
import { waitFor } from "./testing/wait-for.ts";
import { useIpcPoll } from "./useIpcPoll.ts";

function ctxValue(client: StubIpcClient): IpcContextValue {
  return {
    client: client.asClient(),
    logger: {
      debug: () => undefined,
      info: () => undefined,
      warn: () => undefined,
      error: () => undefined,
    } as unknown as IpcContextValue["logger"],
  };
}

/** Build a context value backed by a raw IPCClient (not a StubIpcClient). */
function rawCtxValue(client: IPCClient): IpcContextValue {
  return {
    client,
    logger: {
      debug: () => undefined,
      info: () => undefined,
      warn: () => undefined,
      error: () => undefined,
    } as unknown as IpcContextValue["logger"],
  };
}

/** Build a minimal IPCClient that delegates `call` to the given handler. */
function makeClient(callFn: (method: string) => Promise<unknown>): IPCClient {
  return {
    call: (method: string) => callFn(method),
    onNotification: () => undefined,
    connect: async () => undefined,
    disconnect: async () => undefined,
  } as unknown as IPCClient;
}

function Harness({
  stub: _stub,
  method,
  intervalMs = 50,
  onData,
}: {
  readonly stub: StubIpcClient;
  readonly method: string;
  readonly intervalMs?: number;
  readonly onData: (data: unknown) => void;
}): React.JSX.Element {
  const state = useIpcPoll<unknown>(method, intervalMs, false);
  React.useEffect(() => {
    if (state.data !== undefined) {
      onData(state.data);
    }
  }, [state.data, onData]);
  return <Text>{state.data === undefined ? "loading" : "ok"}</Text>;
}

describe("useIpcPoll", () => {
  test("fires immediately on mount", async () => {
    const stub = new StubIpcClient({ results: { "test.method": { ok: true } } });
    let calls = 0;
    const harness = (
      <IpcContext.Provider value={ctxValue(stub)}>
        <Harness
          stub={stub}
          method="test.method"
          // Longer than the test may take: an answer can only come from the call made on mount.
          intervalMs={60_000}
          onData={() => {
            calls++;
          }}
        />
      </IpcContext.Provider>
    );
    const { unmount } = render(harness);
    await waitFor(() => calls === 1);
    unmount();
    expect(stub.calls.map((c) => c.method)).toEqual(["test.method"]);
  });

  test("re-fires on interval", async () => {
    const stub = new StubIpcClient({ results: { "test.method": { ok: true } } });
    const { unmount } = render(
      <IpcContext.Provider value={ctxValue(stub)}>
        <Harness stub={stub} method="test.method" onData={() => undefined} />
      </IpcContext.Provider>,
    );
    await waitFor(() => stub.calls.length >= 3);
    unmount();
    expect(new Set(stub.calls.map((c) => c.method))).toEqual(new Set(["test.method"]));
  });

  test("paused when mode is 'disconnected'", async () => {
    const stub = new StubIpcClient({ results: { "test.method": { ok: true } } });
    function PausedHarness(): React.JSX.Element {
      useIpcPoll<unknown>("test.method", 50, true);
      return <Text>paused</Text>;
    }
    const { unmount } = render(
      <IpcContext.Provider value={ctxValue(stub)}>
        <PausedHarness />
      </IpcContext.Provider>,
    );
    await new Promise((r) => setTimeout(r, 200));
    unmount();
    expect(stub.calls).toHaveLength(0);
  });

  test("exposes error state without crashing", async () => {
    const stub = new StubIpcClient({
      errors: { "test.method": new Error("socket down") },
    });
    function ErrorHarness(): React.JSX.Element {
      const r = useIpcPoll<unknown>("test.method", 50, false);
      return <Text>{r.error === null ? "no-error" : "error"}</Text>;
    }
    const { lastFrame, unmount } = render(
      <IpcContext.Provider value={ctxValue(stub)}>
        <ErrorHarness />
      </IpcContext.Provider>,
    );
    await waitFor(() => lastFrame() !== "no-error");
    expect(lastFrame()).toBe("error");
    unmount();
  });

  // --- NEW BRANCH COVERAGE TESTS ---

  test("wraps non-Error thrown value in Error (instanceof false arm)", async () => {
    // Throwing a plain string exercises `e instanceof Error ? e : new Error(String(e))` false arm.
    const nonErrorClient = makeClient(async (_method) => {
      // Intentionally throw a non-Error to exercise the String() fallback in catch.
      throw "network-failure-string";
    });

    let capturedError: Error | null = null;

    function NonErrorHarness(): React.JSX.Element {
      const r = useIpcPoll<unknown>("any.method", 50, false);
      React.useEffect(() => {
        if (r.error !== null) {
          capturedError = r.error;
        }
      }, [r.error]);
      return <Text>{r.error === null ? "no-error" : r.error.message}</Text>;
    }

    const { lastFrame, unmount } = render(
      <IpcContext.Provider value={rawCtxValue(nonErrorClient)}>
        <NonErrorHarness />
      </IpcContext.Provider>,
    );

    const error = await waitFor((): Error | null => capturedError);
    expect(error).toBeInstanceOf(Error);
    expect(error.message).toBe("network-failure-string");
    expect(lastFrame()).toContain("network-failure-string");
    unmount();
  });

  test("stale needs data: with none, a disconnected gateway is not stale", () => {
    const stub = new StubIpcClient();
    function StaleHarness(): React.JSX.Element {
      const r = useIpcPoll<unknown>("test.method", 50, true);
      return <Text>{r.stale ? "stale" : "fresh"}</Text>;
    }
    const { lastFrame, unmount } = render(
      <IpcContext.Provider value={ctxValue(stub)}>
        <StaleHarness />
      </IpcContext.Provider>,
    );
    expect(lastFrame()).toContain("fresh");
    unmount();
  });

  test("data is stale once the gateway is gone, and when a later call fails", async () => {
    let fail = false;
    const client = makeClient(async () => {
      if (fail) throw new Error("down");
      return null;
    });
    function Gone({ gone }: { readonly gone: boolean }): React.JSX.Element {
      const r = useIpcPoll<unknown>("test.method", 10, gone);
      // An answer of `null` is an answer: it is not "still loading".
      const data = r.data === undefined ? "no-data" : "data";
      return <Text>{`${data} ${r.stale ? "stale" : "fresh"}`}</Text>;
    }
    const tree = (gone: boolean): React.JSX.Element => (
      <IpcContext.Provider value={rawCtxValue(client)}>
        <Gone gone={gone} />
      </IpcContext.Provider>
    );
    const { lastFrame, rerender, unmount } = render(tree(false));
    await waitFor(() => lastFrame() === "data fresh");
    rerender(tree(true));
    await waitFor(() => lastFrame() === "data stale");
    rerender(tree(false));
    await waitFor(() => lastFrame() === "data fresh");
    fail = true;
    await waitFor(() => lastFrame() === "data stale");
    expect(lastFrame()).toBe("data stale");
    unmount();
  });

  test("stale is false when mode is idle", async () => {
    const stub = new StubIpcClient({ results: { "test.method": { ok: true } } });
    let capturedStale: boolean | null = null;

    function FreshHarness(): React.JSX.Element {
      const r = useIpcPoll<unknown>("test.method", 200, false);
      React.useEffect(() => {
        capturedStale = r.stale;
      }, [r.stale]);
      return <Text>{r.stale ? "stale" : "fresh"}</Text>;
    }

    const { lastFrame, unmount } = render(
      <IpcContext.Provider value={ctxValue(stub)}>
        <FreshHarness />
      </IpcContext.Provider>,
    );

    await waitFor(() => capturedStale !== null);
    expect(lastFrame()).toContain("fresh");
    expect(capturedStale).toBe(false);
    unmount();
  });

  test("interval is cleared on unmount (timer cleanup runs)", async () => {
    // Verify the cleanup function clears the timer — unmounting stops new calls.
    const stub = new StubIpcClient({ results: { "test.method": { ok: true } } });
    const { unmount } = render(
      <IpcContext.Provider value={ctxValue(stub)}>
        <Harness stub={stub} method="test.method" onData={() => undefined} />
      </IpcContext.Provider>,
    );
    await waitFor(() => stub.calls.length >= 1);
    const callsAtUnmount = stub.calls.length;
    unmount();
    // Wait longer than two intervals — if timer was cleared, no new calls arrive
    await new Promise((r) => setTimeout(r, 150));
    expect(stub.calls).toHaveLength(callsAtUnmount);
  });

  test("an answer that comes after the question changed is dropped", async () => {
    const answers = new Map<string, (value: unknown) => void>();
    const client = makeClient((method) => new Promise((resolve) => answers.set(method, resolve)));
    function Shown({ method }: { readonly method: string }): React.JSX.Element {
      return <Text>{useIpcPoll<string>(method, 60_000, false).data ?? "waiting"}</Text>;
    }
    const tree = (method: string): React.JSX.Element => (
      <IpcContext.Provider value={rawCtxValue(client)}>
        <Shown method={method} />
      </IpcContext.Provider>
    );
    const { lastFrame, rerender, unmount } = render(tree("first"));
    await waitFor(() => answers.has("first"));
    rerender(tree("second"));
    await waitFor(() => answers.has("second"));
    answers.get("second")?.("new");
    await waitFor(() => lastFrame() === "new");

    answers.get("first")?.("late");
    await new Promise((r) => setTimeout(r, 50));
    expect(lastFrame()).toBe("new");
    unmount();
  });

  test("a call that fails after the unmount is not reported", async () => {
    let rejectCall: ((reason: unknown) => void) | null = null;
    const client = makeClient(
      () =>
        new Promise((_resolve, reject) => {
          rejectCall = reject;
        }),
    );
    const reported: unknown[] = [];
    const value = rawCtxValue(client);
    value.logger.debug = ((entry: unknown) => {
      reported.push(entry);
    }) as typeof value.logger.debug;

    function Shown(): React.JSX.Element {
      return (
        <Text>{useIpcPoll<unknown>("slow.method", 60_000, false).error?.message ?? "ok"}</Text>
      );
    }
    const { unmount } = render(
      <IpcContext.Provider value={value}>
        <Shown />
      </IpcContext.Provider>,
    );
    const reject = await waitFor((): ((reason: unknown) => void) | null => rejectCall);
    unmount();
    reject(new Error("late-error"));
    await new Promise((r) => setTimeout(r, 50));
    expect(reported).toEqual([]);
  });

  test("error state is cleared after subsequent successful poll", async () => {
    // Verifies that setError(null) is called on success path and that a prior
    // error is replaced by a successful result.
    let callCount = 0;
    const toggleClient = makeClient(async (_method) => {
      callCount++;
      if (callCount === 1) {
        throw new Error("first-call-fails");
      }
      return { recovered: true };
    });

    let lastError: Error | null = null;
    let lastData: unknown = null;

    function ToggleHarness(): React.JSX.Element {
      const r = useIpcPoll<unknown>("toggle.method", 100, false);
      React.useEffect(() => {
        lastError = r.error;
      }, [r.error]);
      React.useEffect(() => {
        lastData = r.data;
      }, [r.data]);
      return <Text>{r.error !== null ? "err" : r.data !== undefined ? "ok" : "wait"}</Text>;
    }

    const { unmount } = render(
      <IpcContext.Provider value={rawCtxValue(toggleClient)}>
        <ToggleHarness />
      </IpcContext.Provider>,
    );

    await waitFor(() => lastData);
    unmount();

    // After the second call succeeds, error should be null and data should be set
    expect(lastData).toEqual({ recovered: true });
    expect(lastError).toBeNull();
    expect(callCount).toBeGreaterThanOrEqual(2);
  });
});
