import { AllRoutesFailedError, LlmProviderError, NoLlmProviderError } from "./provider-error.ts";
import type { BelowFloorRoute, NoRouteDetail, SkippedRoute } from "./route-failover.ts";

/** Only a TRANSPORT-class failure continues the route walk (auth/request errors fail the same at the next vendor). */
export function isTransportFailure(err: unknown): err is LlmProviderError {
  return err instanceof LlmProviderError && err.kind === "transport";
}

/**
 * The walk ended without an answer: nothing was attempted (no provider), every attempt was a
 * transport failure (all routes failed), or the last error is not retryable (rethrown as is).
 */
export function throwWalkFailure(
  task: string,
  attemptedCount: number,
  skipped: SkippedRoute[],
  lastError: unknown,
  airGapBlocked: NoRouteDetail["airGapBlocked"],
  belowFloor: readonly BelowFloorRoute[] = [],
): never {
  if (attemptedCount === 0) {
    throw new NoLlmProviderError(task, {
      skipped,
      airGapBlocked,
      ...(belowFloor.length === 0 ? {} : { belowFloor }),
    });
  }
  if (isTransportFailure(lastError)) {
    throw new AllRoutesFailedError(lastError, skipped);
  }
  throw lastError;
}
