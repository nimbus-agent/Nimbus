import { AGENT_TOOL_SPECS } from "./agent-tools.ts";

/** A fake client that answers the agents.* call and then emits the matching briefReady. */
export function briefClient(sessionId: string, brief: string) {
  const handlers = new Map<string, Array<(p: unknown) => void>>();
  return {
    onNotification(method: string, h: (p: unknown) => void): void {
      const l = handlers.get(method) ?? [];
      l.push(h);
      handlers.set(method, l);
    },
    async call<T>(method: string, _params?: unknown): Promise<T> {
      const agent = method.slice("agents.".length);
      queueMicrotask(() => {
        for (const h of handlers.get(`${agent}.briefReady`) ?? []) {
          h({ sessionId, brief, findings: { gaps: [] } });
        }
      });
      return { sessionId } as T;
    },
    async disconnect(): Promise<void> {},
  };
}

export function specFor(name: string) {
  const s = AGENT_TOOL_SPECS.find((t) => t.name === name);
  if (s === undefined) {
    throw new Error(`no agent tool spec ${name}`);
  }
  return s;
}
