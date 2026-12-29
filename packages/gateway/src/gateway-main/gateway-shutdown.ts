// packages/gateway/src/gateway-main/gateway-shutdown.ts
// How this gateway ends: by a signal (SIGTERM, SIGINT), or because the owner asked for it (`gateway.stop`).
import type { IacChangeControl, RunningChange } from "../connectors/lazy-mesh/iac-runner.ts";
import type { GatewayStopHandler, StopAnswer } from "../ipc/stop-rpc.ts";

/** How long the answer to `gateway.stop` gets to leave before the steps that close its connection. */
const ANSWER_MS = 100;

/** What the shutdown stops, in the order of {@link GatewayShutdown.run}. */
export interface GatewayShutdownDeps {
  readonly changes: IacChangeControl;
  readonly lifecycle: { stop(): void };
  /** Briefing, scheduled workflows, IaC drift; undefined for one this gateway does not have. */
  readonly schedulers: readonly ({ retire(): Promise<unknown> } | undefined)[];
  readonly disposeSidecars: () => void;
  readonly syncScheduler: { stop(): Promise<void> };
  readonly drainToolgen: () => Promise<void>;
  readonly ipc: { stop(): Promise<void> };
  readonly mesh: { disconnect(): Promise<void> };
  readonly index: { close(): void };
  readonly removeStateFile: () => void;
  readonly exit: (code: number) => void;
  readonly log: (line: string) => void;
}

/** A step that fails does not keep the next ones from running: the process ends either way. */
async function attempt(step: () => unknown): Promise<void> {
  try {
    await step();
  } catch {
    // Best effort.
  }
}

export class GatewayShutdown implements GatewayStopHandler {
  private requested = false;
  private running: Promise<void> | undefined;

  constructor(private readonly deps: GatewayShutdownDeps) {}

  runningChanges(): readonly RunningChange[] {
    return this.deps.changes.runningChanges();
  }

  /**
   * The owner's stop. Refused, with nothing changed, while an approved infrastructure change runs: ended
   * half way it can leave the infrastructure partly changed. `force` ends that change, with the few seconds
   * the runner gives it, starting now: the steps before it, a sync above all, can take long.
   */
  request(force: boolean): StopAnswer {
    const changes = this.runningChanges();
    const underWay = this.requested || this.running !== undefined;
    if (!underWay && !force && changes.length > 0) {
      const names = changes.map((c) => c.what).join(", ");
      this.deps.log(`[gateway] stop refused: ${names} is running`);
      return { stopping: false, changes };
    }
    this.deps.changes.refuseNewChanges();
    if (force && changes.length > 0) void attempt(() => this.deps.changes.stop());
    if (!underWay) {
      this.requested = true;
      setTimeout(() => void this.run("stop requested"), ANSWER_MS);
    }
    return { stopping: true, changes };
  }

  /** The shutdown itself. It runs once: a second signal or request joins the first. */
  run(reason: string): Promise<void> {
    this.running ??= this.steps(reason);
    return this.running;
  }

  private async steps(reason: string): Promise<void> {
    const d = this.deps;
    d.log(`[gateway] ${reason} — shutting down`);
    d.changes.refuseNewChanges();
    d.lifecycle.stop();
    // All started before any is awaited: each clears its own timer at once, so a briefing that is still
    // draining (bounded, `BRIEFING_RETIRE_DRAIN_MS`) cannot leave another interval ticking.
    await Promise.all(d.schedulers.map((s) => attempt(() => s?.retire())));
    await attempt(() => d.disposeSidecars());
    await attempt(() => d.syncScheduler.stop());
    await attempt(() => d.drainToolgen());
    try {
      await d.ipc.stop();
    } finally {
      await attempt(() => d.mesh.disconnect());
      await attempt(() => d.index.close());
      d.removeStateFile();
    }
    d.exit(0);
  }
}
