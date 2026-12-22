import type { IPCClient } from "../ipc-client/index.ts";

/**
 * `LongRunningJobRegistry.start()` (gateway side) can emit a progress/done/error
 * notification before the `index.reembed`/`index.rebody` RPC response even reaches this
 * client — trivially for a zero-`await` `dryRun` path, where the job's `run()` resolves
 * synchronously and the "done" emit can be written to the wire before the RPC response
 * frame is. A notification handler that only matches against an already-known `jobId`
 * silently drops anything that arrives first: progress vanishes, and a dropped `done`/`error`
 * leaves this promise unresolved forever. Buffer events until `jobId` is known, then replay
 * them in arrival order — used by `streamReembed`, `streamRebody` and `nimbus guard rebuild`.
 *
 * Once the start call has resolved there is no pending call left for the transport to reject, so a
 * gateway that dies mid-job would leave this promise unresolved; `onClose` rejects it with a
 * connection-lost error instead. Every handler is removed on the first settle.
 */
export function streamJob<TDone extends { jobId: string }>(
  c: Pick<IPCClient, "call" | "onNotification" | "offNotification" | "onClose" | "offClose">,
  call: { method: string; params: Record<string, unknown> },
  events: {
    progressMethod: string;
    doneMethod: string;
    errorMethod: string;
    onProgress: (p: unknown) => void;
  },
): Promise<TDone> {
  return new Promise<TDone>((resolve, reject) => {
    let jobId: string | undefined;
    let settled = false;
    const buffered: Array<{ method: string; payload: unknown }> = [];

    const onProgressN = (n: unknown): void => onEvent(events.progressMethod, n);
    const onDoneN = (n: unknown): void => onEvent(events.doneMethod, n);
    const onErrorN = (n: unknown): void => onEvent(events.errorMethod, n);
    const onClose = (err: Error): void =>
      settle(() => reject(new Error(`gateway connection closed during the job: ${err.message}`)));

    function settle(fn: () => void): void {
      if (settled) return;
      settled = true;
      c.offNotification(events.progressMethod, onProgressN);
      c.offNotification(events.doneMethod, onDoneN);
      c.offNotification(events.errorMethod, onErrorN);
      c.offClose(onClose);
      fn();
    }

    function dispatch(method: string, payload: unknown): void {
      const p = payload as { jobId: string };
      if (jobId === undefined || p.jobId !== jobId) return;
      if (method === events.progressMethod) {
        events.onProgress(payload);
      } else if (method === events.doneMethod) {
        settle(() => resolve(payload as TDone));
      } else if (method === events.errorMethod) {
        settle(() => reject(new Error(`ERROR: ${(payload as { message: string }).message}`)));
      }
    }

    function onEvent(method: string, payload: unknown): void {
      if (jobId === undefined) {
        buffered.push({ method, payload });
        return;
      }
      dispatch(method, payload);
    }

    c.onNotification(events.progressMethod, onProgressN);
    c.onNotification(events.doneMethod, onDoneN);
    c.onNotification(events.errorMethod, onErrorN);
    c.onClose(onClose);

    c.call<{ jobId: string }>(call.method, call.params)
      .then((r) => {
        jobId = r.jobId;
        const toFlush = buffered.splice(0, buffered.length);
        for (const { method, payload } of toFlush) {
          dispatch(method, payload);
        }
      })
      .catch((e: unknown) => settle(() => reject(e)));
  });
}
