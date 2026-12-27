/** A recording fake of the adapter's gateway connection for the capture tool tests. */

import type { IpcCallable } from "../client-surface.ts";
import type { AdapterDeps } from "../tool-runtime.ts";

export function deps(
  impl: (method: string, params: unknown) => Promise<unknown>,
  extra: Partial<AdapterDeps> = {},
): {
  deps: AdapterDeps;
  calls: Array<[string, unknown]>;
} {
  const calls: Array<[string, unknown]> = [];
  const client: IpcCallable = {
    call: async <T>(m: string, p?: unknown) => {
      calls.push([m, p]);
      return (await impl(m, p)) as T;
    },
    disconnect: async () => {},
  };
  return { calls, deps: { getClient: async () => client, ...extra } };
}
