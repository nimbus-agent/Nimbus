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
    // Latch first: refused before `started` is read, so a refusal never records a start.
    assertNotPanicLatched(this.deps.panicLatch);
    if (this.started) return;
    this.started = true;
    const generation = ++this.generation;
    const up: ChatTransport[] = [];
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
      try {
        await t.start(); // NOSONAR S9382: fail-fast — a transport that fails to start aborts start() before any later transport goes live
      } catch (e) {
        await this.abandonStart(generation, up);
        throw e;
      }
      up.push(t);
      await this.afterTransportStart(up, generation);
      if (generation !== this.generation) return;
    }
  }

  /**
   * A transport failed to start: take down the ones this attempt brought up and record the service
   * as not started, so `nimbus chatops start` can retry. Skipped when a newer start() or a stop()
   * already owns the state.
   */
  private async abandonStart(generation: number, up: readonly ChatTransport[]): Promise<void> {
    if (generation !== this.generation) return;
    this.started = false;
    this.generation++;
    await Promise.allSettled(up.map((t) => t.stop()));
  }

  /**
   * A stop() that ran while a transport's start was in flight called its stop() concurrently, so it
   * may have come up after it. Under the latch, take down every transport this attempt brought up and
   * record the service as not running, then refuse. After a plain stop() (not a newer start(), which
   * owns the transports), take the last one down again.
   */
  private async afterTransportStart(
    up: readonly ChatTransport[],
    generation: number,
  ): Promise<void> {
    if (this.deps.panicLatch?.tripped === true) {
      this.started = false;
      this.generation++;
      await Promise.all(up.map((t) => t.stop()));
      assertNotPanicLatched(this.deps.panicLatch);
    }
    const last = up.at(-1);
    if (generation !== this.generation && !this.started && last !== undefined) await last.stop();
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
