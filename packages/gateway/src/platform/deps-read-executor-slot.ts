// packages/gateway/src/platform/deps-read-executor-slot.ts
// Phase 12 slice 7 (invariant I66, static D53): the late-bound handle of the deps-update upstream read. The platform
// assembly makes the slot; `gateway-main.ts` binds `buildDepsReadHandle` into it (it owns the connector dispatcher
// and the egress sink), and only on a gateway that is not demo-rooted (I41). Until it is bound, and so always on a
// demo gateway, `current` is undefined and `ready` is false: the deps-update reader makes no call (offline).
import type { DepsReadHandle } from "../engine/deps-read-executor.ts";

export interface DepsReadExecutorSlot {
  bind(handle: DepsReadHandle): void;
  /** The bound handle, or undefined until one is bound. */
  current(): DepsReadHandle | undefined;
  ready(): boolean;
}

export function createDepsReadExecutorSlot(): DepsReadExecutorSlot {
  let bound: DepsReadHandle | undefined;
  return {
    bind: (handle) => {
      bound = handle;
    },
    current: () => bound,
    ready: () => bound !== undefined,
  };
}
