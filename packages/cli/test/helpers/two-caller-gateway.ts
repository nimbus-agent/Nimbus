/** One caller's `agents.<agent>` answer, as `<agent>.briefReady` carries it. */
export interface CallerBrief {
  readonly brief: string;
  readonly findings: unknown;
}

/**
 * The IPC client of a command that is not the gateway's only caller. The gateway sends most briefs to
 * every connection, so this one also hears the brief another program asked for: once while its own
 * `agents.<agent>` call is still open, once more after that call was answered, and then its own.
 */
export function clientBesideAnotherCaller(
  agent: string,
  briefs: { readonly theirs: CallerBrief; readonly mine: CallerBrief },
) {
  const handlers = new Map<string, (params: unknown) => void>();
  const send = (sessionId: string, b: CallerBrief): void => {
    handlers.get(`${agent}.briefReady`)?.({ sessionId, ...b });
  };
  return {
    connect: async (): Promise<void> => {},
    disconnect: async (): Promise<void> => {},
    onNotification: (event: string, handler: (params: unknown) => void): void => {
      handlers.set(event, handler);
    },
    call: async (method: string): Promise<unknown> => {
      if (method !== `agents.${agent}`) return undefined;
      send("their-session", briefs.theirs);
      setTimeout(() => {
        send("their-session", briefs.theirs);
        send("my-session", briefs.mine);
      }, 0);
      return { sessionId: "my-session" };
    },
  };
}
