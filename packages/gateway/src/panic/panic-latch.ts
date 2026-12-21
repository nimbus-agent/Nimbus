/**
 * The in-memory latch `nimbus panic` trips (spec § Step order, steps 1–2). Once tripped it stays
 * tripped for the rest of this gateway process: the LAN listener refuses to start again, the
 * ChatOps service refuses `chatops.start`, and the outbound LAN client refuses to open a session
 * with the (now rotated) identity keypair any in-memory holder still has.
 *
 * Production assembly creates exactly one (`platform/assemble/panic-latch-boot.ts`) and hands the
 * same instance to every component that must obey it. A component built without one (tests, other
 * assemblies) treats the latch as never tripped.
 */
export class PanicLatch {
  private latched = false;

  /** Latch for good. Idempotent; there is no reset. */
  trip(): void {
    this.latched = true;
  }

  get tripped(): boolean {
    return this.latched;
  }
}

/** The message of every refusal made under a tripped latch. */
export const PANIC_LATCHED = "panic_latched";

/** Throws `panic_latched` when `latch` is present and tripped; an absent latch never refuses. */
export function assertNotPanicLatched(latch: PanicLatch | undefined): void {
  if (latch?.tripped === true) throw new Error(PANIC_LATCHED);
}
