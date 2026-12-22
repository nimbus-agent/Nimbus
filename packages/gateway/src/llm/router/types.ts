/** The router's configuration and the two shapes it reports about a resolved route. */

import type { LlmTaskType } from "../types.ts";

export type LlmRouterConfig = {
  preferLocal: boolean;
  localModel: string;
  minReasoningParams: number;
  enforceAirGap: boolean;
  /**
   * An explicit ordering of route ids (`"<provider>/<model>"`) to try first, before the
   * preferLocal ordering. `platform/assemble.ts` warn-logs and DROPS an unresolvable entry before
   * this config is built (a throw in the `[llm]` parser would revert the WHOLE section,
   * `enforce_air_gap` included). Unnamed routes still follow — see `orderedRoutes`.
   */
  readonly routePriority?: readonly string[];
  /**
   * `[llm.tasks]` route pins: for a given task, always try this route id FIRST — ahead of
   * `routePriority` and the `preferLocal` ordering alike. A pin REORDERS candidates; it never
   * exempts one, so `eligibleRoutes`' air-gap exclusion and capability floor still apply to a
   * pinned route exactly as to any other (a pin naming a remote route under `enforce_air_gap`
   * must not resurrect it — that would turn a routing preference into a security hole). A pin
   * naming a route id that is not currently registered, or that resolves but is unavailable,
   * fails OPEN: the walk falls through to normal ordering rather than coming up empty, since a
   * stale pin should degrade to a working answer, not an outage — the pin can only choose among
   * routes that are already registered and already ledgered, so it cannot widen egress.
   *
   * `ReadonlyMap`: the constructor copies it into a private MUTABLE map for `setTaskPin`.
   */
  readonly taskPins?: ReadonlyMap<LlmTaskType, string>;
};

/**
 * The provider `resolveForSynthesis()` selected for an `[agents]` brief synthesis attempt, plus
 * whether it runs on this machine. `isLocal` is derived from the resolved route's
 * `provider.isLocal` — never from `prefersLocal()`/`config.preferLocal`, which express only a
 * preference — so a caller enforcing `[agents].synthesis = "local"` can refuse a resolved remote
 * provider rather than trust config intent.
 */
export type ResolvedSynthesisProvider = {
  readonly providerId: string;
  readonly modelName: string;
  readonly isLocal: boolean;
};

export type LlmTaskStatus = {
  providerId: string;
  modelName: string;
  isAvailable: boolean;
  reason: string;
  // Populated only when the preferred provider is unavailable: the provider generate() would
  // actually fall back to, so the status reflects real routing rather than just config intent.
  fallback?: { providerId: string; modelName: string };
};
