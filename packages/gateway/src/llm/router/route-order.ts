/** The priority order of a task's routes, and the capability floor. Gates are applied by the router. */

import type { LlmTaskType, ModelRoute } from "../types.ts";

// Orders routes local-first or remote-first per `preferLocal`, preserving each half's
// relative (registration) order. Module-level, mirroring `midTruncate` above — no
// per-instance state is involved.
function byPreference(routes: readonly ModelRoute[], preferLocal: boolean): ModelRoute[] {
  const local = routes.filter((r) => r.provider.isLocal);
  const remote = routes.filter((r) => !r.provider.isLocal);
  return preferLocal ? [...local, ...remote] : [...remote, ...local];
}

export function baseOrderedRoutes(
  all: readonly ModelRoute[],
  explicit: readonly string[] | undefined,
  preferLocal: boolean,
): ModelRoute[] {
  if (explicit !== undefined && explicit.length > 0) {
    const byId = new Map(all.map((r) => [r.routeId, r]));
    // Nothing throws for an unresolvable entry: `platform/assemble.ts` already warn-logged
    // and dropped it (by name) before this router was constructed. Anything still missing
    // here was unregistered at runtime, so skipping is correct.
    const ordered = explicit
      .map((id) => byId.get(id))
      .filter((r): r is ModelRoute => r !== undefined);
    const named = new Set(ordered.map((r) => r.routeId));
    // The unnamed tail still honours preferLocal. Leaving it in registration order
    // would make the fallback order depend on config-file ordering, which is
    // arbitrary — and would quietly ignore prefer_local for exactly the routes the
    // user did not think to rank. Appending them at all (rather than dropping) is
    // deliberate: a route added to [llm.local.*] but forgotten in route_priority
    // should still be reachable, not invisible.
    return [
      ...ordered,
      ...byPreference(
        all.filter((r) => !named.has(r.routeId)),
        preferLocal,
      ),
    ];
  }
  return byPreference(all, preferLocal);
}

// Orders every registered route for a task: the router's pin for it first (if it
// resolves to a registered route), then `config.routePriority` entries (in the order given,
// skipping any that no longer resolve to a registered route), then everything else ordered by
// `preferLocal`. The pin is applied as a reorder over the fully-computed base ordering — never
// a separate "insert unconditionally" branch — so a pin can promote a route already present in
// routePriority or the preferLocal tail without duplicating it, and so it never adds a route
// this task's caller has not already deemed eligible; `eligibleRoutes` filters (air-gap,
// capability floor, availability) are applied to the RESULT of this ordering, unchanged.
export function withPinFirst(base: ModelRoute[], pinnedRouteId: string | undefined): ModelRoute[] {
  if (pinnedRouteId === undefined) return base;
  const pinnedIndex = base.findIndex((r) => r.routeId === pinnedRouteId);
  // -1 (not registered / not in this ordering at all) and 0 (already first) both need no
  // change — fail OPEN on the former by returning the untouched normal ordering, deliberately:
  // a stale pin degrades to a working answer rather than an outage, and this method has no way
  // to know here whether "not found" means unregistered or excluded by a filter applied later.
  if (pinnedIndex <= 0) return base;
  const pinned = base[pinnedIndex];
  if (pinned === undefined) return base; // unreachable given the bounds check above; type-narrowing only
  return [pinned, ...base.slice(0, pinnedIndex), ...base.slice(pinnedIndex + 1)];
}

/** Reasoning and agent steps need a model at least `minReasoningParams` large, when its size is known. */
export function meetsCapabilityFloor(
  route: ModelRoute,
  task: LlmTaskType,
  minReasoningParams: number,
): boolean {
  if (task !== "reasoning" && task !== "agent_step") return true;
  if (route.meta.parameterCount === undefined) return true;
  return route.meta.parameterCount >= minReasoningParams;
}
