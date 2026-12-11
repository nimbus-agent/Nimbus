import type { mock } from "bun:test";

/** The recorded calls of a `ctx.notify` Bun mock (typed as a plain function on the context). */
export function notifyCalls(notify: unknown): ReturnType<typeof mock>["mock"]["calls"] {
  return (notify as ReturnType<typeof mock>).mock.calls;
}
