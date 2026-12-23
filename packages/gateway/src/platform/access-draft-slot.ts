/**
 * The late-bound executors of `nimbus access draft` (I72 (f)). `gateway-main.ts` binds them, because it has
 * the connector dispatcher and the egress sink, and only on a gateway that is not demo-rooted (I41). Until
 * then `current` is undefined and the draft refuses.
 */
import type { AccessDraftHandle } from "../engine/access-draft-executor.ts";

export interface AccessDraftSlot {
  bind(handle: AccessDraftHandle): void;
  current(): AccessDraftHandle | undefined;
}

export function createAccessDraftSlot(): AccessDraftSlot {
  let bound: AccessDraftHandle | undefined;
  return {
    bind: (handle) => {
      bound = handle;
    },
    current: () => bound,
  };
}
