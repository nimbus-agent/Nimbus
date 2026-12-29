// Writes the alerts of one run, all or none.

import type { SyncContext } from "../../sync/types.ts";
import type { Episode, MuteState } from "./alert-episodes.ts";
import { alertItem } from "./alert-item.ts";

export type AlertToStore = {
  readonly episode: Episode;
  /** What the tool says now; without it the stored text stays. */
  readonly summary: string | undefined;
  readonly muted: MuteState;
  readonly baseline: boolean;
};

export function storeAlerts(
  ctx: SyncContext,
  service: string,
  alerts: readonly AlertToStore[],
): void {
  const syncedAtMs = Date.now();
  ctx.writeBatch(() => {
    for (const alert of alerts) ctx.upsertItem(alertItem({ service, ...alert, syncedAtMs }));
  });
}
