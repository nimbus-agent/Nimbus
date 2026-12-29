// packages/gateway/src/engine/settle-shared.ts
// The small reply-reading helpers both bound-write settlers share (`iac-settle.ts`, `k8s-settle.ts`;
// invariant I54). Pure: no I/O, no capability, nothing that settles a plan on its own.
import { PrepareRefusedError } from "./prepare-step.ts";

/** A settle refusal with its fixed reason (`PREPARE_REFUSALS`). */
export function refuse(reason: string): PrepareRefusedError {
  return new PrepareRefusedError(reason);
}
