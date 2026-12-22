import type { IPCClient } from "../../ipc-client/index.ts";

export function harness(handler: (method: string, params: unknown) => unknown) {
  const calls: Array<{ method: string; params: unknown }> = [];
  const client = {
    call: async (method: string, params: unknown) => {
      calls.push({ method, params });
      return handler(method, params);
    },
  } as unknown as IPCClient;
  let out = "";
  let err = "";
  return {
    calls,
    deps: {
      client,
      stdout: (s: string) => {
        out += s;
      },
      stderr: (s: string) => {
        err += s;
      },
    },
    stdout: () => out,
    stderr: () => err,
  };
}
