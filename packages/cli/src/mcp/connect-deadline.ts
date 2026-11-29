/**
 * How long the adapter waits on a gateway that has accepted a connection but does not answer.
 * A down gateway fails at once (no state file, refused socket); a hung or overloaded one never
 * answers, and without a bound the editor's MCP process never answers `initialize` either.
 */
export const MCP_CONNECT_TIMEOUT_MS = 5000;

/** The connect or the startup `session.declareKind` got no answer in time, or the adapter closed. */
export class ConnectDeadlineError extends Error {
  constructor(readonly reason: "timeout" | "closed") {
    super(
      reason === "timeout"
        ? "the gateway accepted the connection but did not answer in time"
        : "the adapter closed while connecting",
    );
    this.name = "ConnectDeadlineError";
  }
}

/**
 * `work`'s result, or a {@link ConnectDeadlineError} after `ms` or as soon as `closed` settles,
 * whichever comes first. `work` keeps running; its late result or failure is swallowed here and
 * is the caller's to release (a late socket must still be disconnected). The timer is always
 * cleared, so a settled race never holds the process open.
 */
export function withDeadline<T>(work: Promise<T>, ms: number, closed: Promise<void>): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new ConnectDeadlineError("timeout")), ms);
    const settle = (fn: () => void): void => {
      clearTimeout(timer);
      fn();
    };
    void closed.then(() => settle(() => reject(new ConnectDeadlineError("closed"))));
    work.then(
      (v) => settle(() => resolve(v)),
      (e: unknown) => settle(() => reject(e)),
    );
  });
}
