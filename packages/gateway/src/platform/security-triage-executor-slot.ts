// packages/gateway/src/platform/security-triage-executor-slot.ts
// Phase 12 slice 5 (T8): the late-bound factory for the owner's security triage executor. The platform
// assembly makes the slot; `gateway-main.ts` binds `buildSecurityTriageExecutor` into it (it owns the
// connector dispatcher and the egress sink), and only on a gateway that is not demo-rooted (I41). Until it
// is bound, and so always on a demo gateway, `make` throws and `ready` is false: a triage refuses.
import type { ToolExecutor } from "../engine/executor.ts";

/** Builds the triage executor for one call: consent on the asking connection, a human answer only. */
export type SecurityTriageMakeExecutor = (opts: {
  readonly clientId: string;
  /** Told when an approval was refused because it did not come from a person. */
  readonly onNonHuman: () => void;
  /** Told each time a prompt is put to the owner; a write refused with no prompt never calls it. */
  readonly onAsk: () => void;
}) => ToolExecutor;

export interface SecurityTriageExecutorSlot {
  bind(make: SecurityTriageMakeExecutor): void;
  /** The bound factory's executor; throws until a factory is bound. */
  readonly make: SecurityTriageMakeExecutor;
  ready(): boolean;
}

export const NO_SECURITY_TRIAGE_EXECUTOR = "no security triage executor";

export function createSecurityTriageExecutorSlot(): SecurityTriageExecutorSlot {
  let bound: SecurityTriageMakeExecutor | undefined;
  return {
    bind: (make) => {
      bound = make;
    },
    make: (opts) => {
      if (bound === undefined) throw new Error(NO_SECURITY_TRIAGE_EXECUTOR);
      return bound(opts);
    },
    ready: () => bound !== undefined,
  };
}
