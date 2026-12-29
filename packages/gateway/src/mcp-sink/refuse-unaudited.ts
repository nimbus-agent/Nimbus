import type { CaptureRefusalCounter } from "./capture-rate-limit.ts";
import { CaptureError, type CaptureErrorCode } from "./capture-types.ts";

/** Refuses without an audit row: the refusal is counted instead, so the attempt limit stays a bound. */
export function refuseUnaudited(
  deps: { readonly refusals: CaptureRefusalCounter },
  code: CaptureErrorCode,
  detail: string,
): never {
  deps.refusals.bump(code);
  throw new CaptureError(code, detail);
}
