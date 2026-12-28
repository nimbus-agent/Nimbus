import type { IPCClient } from "../ipc-client/index.ts";

/** What a pass with progress notifications adds: how to show one, and how to end the line. */
export interface PassProgress {
  readonly onProgress: (params: unknown) => void;
  readonly onSettled: () => void;
}

/**
 * Starts a background pass (`method` answers with a job id at once) and resolves with what
 * `<family>.passDone` carries, or rejects with `<family>.passError`'s message.
 *
 * A pass legitimately runs minutes, so this wait has NO timeout: the client's request timeout bounds
 * only the call that returns the job id. A gateway that dies mid-pass would leave neither a pending
 * call to reject nor a notification to come, so the connection closing is what ends the wait.
 *
 * Every handler is removed on the first settle: the same client goes on to run the brief that
 * follows the pass.
 */
export function awaitBackgroundPass<T>(
  client: IPCClient,
  family: string,
  method: string,
  progress?: PassProgress,
): Promise<T> {
  const done = `${family}.passDone`;
  const failed = `${family}.passError`;
  const progressed = `${family}.passProgress`;
  return new Promise((resolve, reject) => {
    const onDone = (n: unknown): void => {
      teardown();
      resolve(n as T);
    };
    const onError = (n: unknown): void => {
      settleReject(new Error((n as { message: string }).message));
    };
    const onClose = (err: Error): void => {
      settleReject(new Error(`gateway connection closed during the pass: ${err.message}`));
    };
    const teardown = (): void => {
      if (progress !== undefined) client.offNotification(progressed, progress.onProgress);
      client.offNotification(done, onDone);
      client.offNotification(failed, onError);
      client.offClose(onClose);
      progress?.onSettled();
    };
    function settleReject(e: Error): void {
      teardown();
      reject(e);
    }

    if (progress !== undefined) client.onNotification(progressed, progress.onProgress);
    client.onNotification(done, onDone);
    client.onNotification(failed, onError);
    client.onClose(onClose);
    client.call<{ jobId: string }>(method, {}).catch((err: unknown) => {
      settleReject(err instanceof Error ? err : new Error(String(err)));
    });
  });
}
