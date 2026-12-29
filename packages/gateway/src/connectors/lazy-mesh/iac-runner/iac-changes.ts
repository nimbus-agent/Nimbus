// packages/gateway/src/connectors/lazy-mesh/iac-runner/iac-changes.ts
// The approved infrastructure changes the runner is carrying out. A plain `nimbus stop` is refused while
// one runs (`gateway-main/gateway-shutdown.ts`): ended half way, it can leave the infrastructure partly changed.

import { IAC_CHANGE_NAMES } from "../../connector-writes/iac-change-names.ts";

export interface RunningChange {
  readonly what: string;
  /** When the runner was called, in milliseconds since 1970. */
  readonly startedAt: number;
}

/** What a stop needs of the runner. */
export interface IacChangeControl {
  /** From the call until it has its answer AND its process is gone. */
  runningChanges(): readonly RunningChange[];
  /** From here a new change is refused; reads and plans go on until `stop`. */
  refuseNewChanges(): void;
  stop(): Promise<void>;
}

export class IacRunningChanges {
  /** How many things still hold a change: its call, and its process. */
  private readonly holds = new Map<RunningChange, number>();

  /** The change `toolId` is, held once for its call; undefined for a tool that changes nothing. */
  begin(toolId: string): RunningChange | undefined {
    const what = Object.hasOwn(IAC_CHANGE_NAMES, toolId) ? IAC_CHANGE_NAMES[toolId] : undefined;
    if (what === undefined) return undefined;
    const change = { what, startedAt: Date.now() };
    this.hold(change);
    return change;
  }

  hold(change: RunningChange | undefined): void {
    if (change !== undefined) this.holds.set(change, (this.holds.get(change) ?? 0) + 1);
  }

  /** The change is over once nothing holds it. */
  release(change: RunningChange | undefined): void {
    if (change === undefined) return;
    const left = (this.holds.get(change) ?? 0) - 1;
    if (left > 0) this.holds.set(change, left);
    else this.holds.delete(change);
  }

  list(): readonly RunningChange[] {
    return [...this.holds.keys()];
  }
}
