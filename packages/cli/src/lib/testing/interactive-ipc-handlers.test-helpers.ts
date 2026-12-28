import type { IPCClient } from "../../ipc-client/index.ts";

export interface RecordedCall {
  method: string;
  params: unknown;
}

export function makeMultiClient(): {
  client: IPCClient;
  fire: (method: string, params: unknown) => Promise<void>;
  calls: RecordedCall[];
} {
  const calls: RecordedCall[] = [];
  const handlers = new Map<string, (params: unknown) => void | Promise<void>>();
  const fake = {
    onNotification: (method: string, handler: (params: unknown) => void | Promise<void>) => {
      handlers.set(method, handler);
    },
    call: async (method: string, params: unknown): Promise<unknown> => {
      calls.push({ method, params });
      return undefined;
    },
  };
  const fire = async (method: string, params: unknown): Promise<void> => {
    const h = handlers.get(method);
    if (h === undefined) throw new Error(`no handler for "${method}"`);
    await h(params);
  };
  return { client: fake as unknown as IPCClient, fire, calls };
}
