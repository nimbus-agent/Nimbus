import type { ChatopsStatus } from "../ipc/chatops-rpc.ts";
import { assertNotPanicLatched, type PanicLatch } from "../panic/panic-latch.ts";
import type { ChatTransport } from "./transport/transport.ts";
import type { ChatMessage, ChatPlatform, ParsedCommand } from "./types.ts";

/**
 * Lifecycle seam for the ChatOps subsystem. Collaborators (transports, the bound intent-router
 * handler, channel counts, the dry-run parser) are injected so the service stays unit-testable; the
 * gateway boot builds the concrete graph (identity mapper → policy resolvers → reply dispatcher →
 * approval presenter → intent router → transports) and hands it here.
 */
export interface ChatopsServiceDeps {
  readonly enabled: boolean;
  readonly transports: readonly ChatTransport[];
  /** The intent router's `handle`, already wired with the reply dispatcher + owner-routed gate. */
  readonly handleMessage: (m: ChatMessage) => Promise<void>;
  /** Count of policy-bound channels for a platform (status surface only). */
  readonly channelsForPlatform: (platform: ChatPlatform) => number;
  /** Dry-run parse for `chatops.test` (no side effects). */
  readonly testParse: (text: string) => ParsedCommand;
  readonly nowMs?: () => number;
  /**
   * The gateway's panic latch (`nimbus panic`, step 2). Once tripped, `start()` refuses with
   * `panic_latched` for the rest of this process. Absent (tests, other assemblies) means never tripped.
   */
  readonly panicLatch?: PanicLatch | undefined;
}

export class ChatopsService {
  private lastEventAt: number | undefined;
  private started = false;
  /** Bumped by every start() and stop(): a start() whose generation is stale was overtaken. */
  private generation = 0;
  constructor(private readonly deps: ChatopsServiceDeps) {}

  private now(): number {
    return (this.deps.nowMs ?? (() => Date.now()))();
  }

  status(): ChatopsStatus {
    const platforms = this.deps.transports.map((t) => ({
      name: t.platform,
      connected: t.connected(),
      channels: this.deps.channelsForPlatform(t.platform),
    }));
    return this.lastEventAt === undefined
      ? { enabled: this.deps.enabled, platforms }
      : { enabled: this.deps.enabled, platforms, lastEventAt: this.lastEventAt };
  }

  async start(): Promise<void> {
    // Latch first: a refusal mid-loop below leaves `started` true, which is harmless because every
    // later start() is refused here before `started` is read.
    assertNotPanicLatched(this.deps.panicLatch);
    if (this.started) return;
    this.started = true;
    const generation = ++this.generation;
    for (const t of this.deps.transports) {
      // A stop() since this start() began (panic's step 2 included) ends the loop: bring nothing
      // more up. The latch is re-checked too: a panic that lands during an earlier transport's start
      // must not bring a later transport up afterwards.
      if (generation !== this.generation) return;
      assertNotPanicLatched(this.deps.panicLatch);
      t.onMessage(async (m) => {
        this.lastEventAt = this.now();
        await this.deps.handleMessage(m);
      });
      await t.start(); // NOSONAR S9382: fail-fast — a transport that fails to start aborts start() before any later transport goes live
      await this.afterTransportStart(t, generation);
      if (generation !== this.generation) return;
    }
  }

  /**
   * A stop() that ran while `t.start()` was in flight called `t.stop()` concurrently, so `t` may have
   * come up after it. Take `t` down again when the service is latched or stopped (not when a newer
   * start() owns it), then refuse under the latch.
   */
  private async afterTransportStart(t: ChatTransport, generation: number): Promise<void> {
    const latched = this.deps.panicLatch?.tripped === true;
    if (latched || (generation !== this.generation && !this.started)) await t.stop();
    assertNotPanicLatched(this.deps.panicLatch);
  }

  /** True between a `start()` and the next `stop()` (`nimbus panic` step 2 counts it). */
  isRunning(): boolean {
    return this.started;
  }

  async stop(): Promise<void> {
    this.started = false;
    this.generation++;
    // Concurrent on purpose: a transport that fails to stop must not leave the others running.
    await Promise.all(this.deps.transports.map((t) => t.stop()));
  }

  testParse(text: string): ParsedCommand {
    return this.deps.testParse(text);
  }
}
