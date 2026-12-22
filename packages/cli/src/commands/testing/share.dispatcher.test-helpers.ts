import type { ShareIpc } from "../share.ts";

interface Call {
  method: string;
  params?: unknown;
}

export function fakeClient(result: unknown = {}): { client: ShareIpc; calls: Call[] } {
  const calls: Call[] = [];
  const client: ShareIpc = {
    call: async <T>(method: string, params?: unknown): Promise<T> => {
      calls.push({ method, params });
      return result as T;
    },
  };
  return { client, calls };
}
