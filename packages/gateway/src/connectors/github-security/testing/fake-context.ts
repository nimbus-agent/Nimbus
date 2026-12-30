/** A sync context that only counts what the alert client does with the shared request limit. Test support. */
import type { SyncContext } from "../../../sync/types.ts";
import { silentSyncContextExtras } from "../../connector-sync-test-helpers.ts";

export function limiterContext(): {
  readonly ctx: SyncContext;
  readonly acquired: string[];
  readonly penalised: number[];
} {
  const acquired: string[] = [];
  const penalised: number[] = [];
  const ctx = {
    ...silentSyncContextExtras(),
    rateLimiter: {
      acquire: (provider: string) => {
        acquired.push(provider);
        return Promise.resolve();
      },
      penalise: (_provider: string, ms: number) => penalised.push(ms),
    },
  } as unknown as SyncContext;
  return { ctx, acquired, penalised };
}
