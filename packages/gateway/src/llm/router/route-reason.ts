/** The reason string of a task's preferred route. */

import type { LlmTaskType, ModelRoute } from "../types.ts";
import { meetsCapabilityFloor } from "./route-order.ts";
import type { LlmRouterConfig } from "./types.ts";

export interface RouteReasonContext {
  readonly config: LlmRouterConfig;
  /** The route id pinned for the task, if any. */
  readonly pinnedRouteId: string | undefined;
  readonly routes: readonly ModelRoute[];
}

/** Why `route` is the one `task` prefers, as `getStatus` reports it. */
export function routeReason(task: LlmTaskType, route: ModelRoute, ctx: RouteReasonContext): string {
  const isLocal = route.provider.isLocal;
  if (ctx.config.enforceAirGap && isLocal) return "air-gap";
  // A task pin can select a route the preferLocal branches below would otherwise mis-explain:
  // e.g. `preferLocal: false` with a pin naming a LOCAL route falls through to
  // "no-remote-provider" below, which is false — a remote route IS registered, it is simply
  // outranked by the pin — and the mirror case (`preferLocal: true`, a remote pin) falls
  // through to "no-local-provider"/"local-below-reasoning-floor", equally false. Checked
  // before every preferLocal-derived branch so the pin, when it is the actual reason this
  // route won, always wins over a guess based on `preferLocal` alone.
  if (ctx.pinnedRouteId === route.routeId) return "task-pin";
  if (ctx.config.preferLocal && isLocal) return "prefer-local";
  if (!ctx.config.preferLocal && !isLocal) return "prefer-remote";
  // The preferred provider does not match the configured preference.
  if (ctx.config.preferLocal && !isLocal) {
    // A local provider may be registered but skipped because it falls below the reasoning
    // capability floor — distinguish that from "no local provider registered at all".
    return localProviderBelowFloor(task, ctx) ? "local-below-reasoning-floor" : "no-local-provider";
  }
  return "no-remote-provider";
}

// True when a local route is registered for this task but was excluded by the reasoning
// capability floor (only reasoning/agent_step carry a floor).
function localProviderBelowFloor(task: LlmTaskType, ctx: RouteReasonContext): boolean {
  for (const route of ctx.routes) {
    if (!route.provider.isLocal) continue;
    if (!meetsCapabilityFloor(route, task, ctx.config.minReasoningParams)) return true;
  }
  return false;
}
