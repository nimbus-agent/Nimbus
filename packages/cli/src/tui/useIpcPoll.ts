import { useEffect, useState } from "react";

import { useIpc } from "./ipc-context.ts";

export interface IpcPollState<T> {
  /** `undefined` until a first answer: an answer of `null` is an answer. */
  data: T | undefined;
  error: Error | null;
  /** There is data, and the gateway is gone or the last call failed. */
  stale: boolean;
}

export function useIpcPoll<T>(
  method: string,
  intervalMs: number,
  disconnected: boolean,
): IpcPollState<T> {
  const { client, logger } = useIpc();
  const [data, setData] = useState<T | undefined>(undefined);
  const [error, setError] = useState<Error | null>(null);

  useEffect(() => {
    if (disconnected) {
      return undefined;
    }
    let dropped = false;
    const run = async (): Promise<void> => {
      try {
        const next = await client.call<T>(method);
        if (!dropped) {
          setData(() => next);
          setError(null);
        }
      } catch (e) {
        if (!dropped) {
          const wrapped = e instanceof Error ? e : new Error(String(e));
          setError(wrapped);
          logger.debug({ event: "tui.poll.error", method, err: wrapped.message }, "poll failed");
        }
      }
    };
    void run();
    const timer = setInterval(() => {
      void run();
    }, intervalMs);
    return () => {
      dropped = true;
      clearInterval(timer);
    };
  }, [client, logger, method, intervalMs, disconnected]);

  const stale = data !== undefined && (disconnected || error !== null);
  return { data, error, stale };
}
