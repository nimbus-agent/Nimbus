/** The seams `nimbus computer` needs from the outside world. */

import type { TtyState } from "../../lib/owner-terminal.ts";

/** Where rendered output goes. Injected so rendering is testable without a live process. */
export interface OutcomeSink {
  readonly out: (s: string) => void;
  readonly err: (s: string) => void;
}

/** The slice of the IPC client this command uses. Narrow so a test can supply one. */
export interface ComputerClient {
  onNotification(method: string, handler: (params: unknown) => unknown): void;
  call(method: string, params: unknown): Promise<unknown>;
}

/**
 * Seams this command needs from the outside world. Injected, matching `exec.ts`'s `RunExecDeps`,
 * so the orchestration is testable without a live Gateway.
 */
export interface RunComputerDeps {
  readonly runWithClient: <T>(fn: (c: ComputerClient) => Promise<T>) => Promise<T>;
  readonly ask: (message: string) => Promise<unknown>;
  readonly sink: OutcomeSink;
  readonly setExitCode: (code: number) => void;
  /** Paces the session-status poll loop that watches an open session for its close. */
  readonly sleep: (ms: number) => Promise<void>;
  /**
   * Register an interrupt handler; returns an unregister function.
   *
   * Injected rather than calling `process.on` inline for the usual reason — a test cannot raise a
   * real SIGINT portably (Windows has no `kill -INT` to a specific process from `bun test`) — and
   * for one specific to this command: leaving a real listener attached after a test would change how
   * the TEST RUNNER responds to Ctrl-C.
   */
  readonly onSignal: (handler: () => void) => () => void;
  /** Which of stdin/stdout are terminals; injected so the no-terminal refusal is testable. */
  readonly tty: () => TtyState;
}

/**
 * The production {@link RunComputerDeps.onSignal}: SIGINT and SIGTERM both reach `handler`, and the
 * returned function removes BOTH registrations. Exported only so a test can prove that symmetry
 * against the real `process` without raising a signal — a listener left behind would outlive the
 * command and answer a later Ctrl-C meant for whatever runs next.
 */
export function onProcessInterrupt(handler: () => void): () => void {
  process.on("SIGINT", handler);
  process.on("SIGTERM", handler);
  return () => {
    process.off("SIGINT", handler);
    process.off("SIGTERM", handler);
  };
}
