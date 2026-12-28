/** Whether the machine is online, marking connectors skipped while it is not and looking again. */

import type { Database } from "bun:sqlite";
import { getConnectorHealth, transitionHealth } from "../../connectors/health.ts";
import { SKIP_HEALTH_STATES } from "./health-gate.ts";

const CONNECTIVITY_RECHECK_MS = 30_000;

export type ConnectivityWatchDeps = {
  db: Database;
  isOnline: () => Promise<boolean>;
  serviceIds: () => Iterable<string>;
  isStopped: () => boolean;
  /** Called after every probe that found the machine online. */
  onOnline: () => void;
  initialOnline: boolean;
};

export class ConnectivityWatch {
  private _online: boolean;
  private recheckHandle: ReturnType<typeof setTimeout> | null = null;

  constructor(private readonly deps: ConnectivityWatchDeps) {
    this._online = deps.initialOnline;
  }

  get online(): boolean {
    return this._online;
  }

  /** Arms one recheck, unless one is already armed or the scheduler has stopped. */
  scheduleRecheck(): void {
    if (this.recheckHandle !== null || this.deps.isStopped()) {
      return;
    }
    this.recheckHandle = setTimeout(() => {
      this.recheckHandle = null;
      void this.probe();
    }, CONNECTIVITY_RECHECK_MS);
  }

  cancelRecheck(): void {
    if (this.recheckHandle !== null) {
      clearTimeout(this.recheckHandle);
      this.recheckHandle = null;
    }
  }

  async probe(): Promise<void> {
    const online = await this.deps.isOnline();
    this._online = online;
    if (!online) {
      for (const id of this.deps.serviceIds()) {
        const health = getConnectorHealth(this.deps.db, id);
        if (!SKIP_HEALTH_STATES.has(health.state) && health.state !== "error") {
          transitionHealth(this.deps.db, id, { type: "skipped_offline" });
        }
      }
      this.scheduleRecheck();
      return;
    }
    this.deps.onOnline();
  }
}
