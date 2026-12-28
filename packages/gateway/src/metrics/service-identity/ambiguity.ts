/** Binding keys that more than one service claims, and when that is reported. */

import type { ServiceConfig } from "../dora-config.ts";
import type {
  AmbiguousBindingCandidate,
  AmbiguousBindingWarner,
  AmbiguousBindingWarning,
  ServiceIdentityResolution,
} from "./types.ts";

/**
 * F3: precomputes which binding keys are ambiguous, once, from `configs`
 * alone — independent of any item. `keysFor` extracts every key a given
 * `ServiceConfig` claims (its `pagerdutyServices` list, or its `repos`
 * rendered as `${provider}:${providerId}` strings); a key claimed by more
 * than one config is ambiguous.
 */
export function indexAmbiguousBindings(
  configs: ReadonlyMap<string, ServiceConfig>,
  bindingKind: AmbiguousBindingWarning["bindingKind"],
  keysFor: (cfg: ServiceConfig) => Iterable<string>,
): Map<string, AmbiguousBindingCandidate> {
  const claimantsByKey = new Map<string, ServiceConfig[]>();
  for (const cfg of configs.values()) {
    for (const key of keysFor(cfg)) {
      const claimants = claimantsByKey.get(key);
      if (claimants === undefined) {
        claimantsByKey.set(key, [cfg]);
      } else {
        claimants.push(cfg);
      }
    }
  }

  const ambiguous = new Map<string, AmbiguousBindingCandidate>();
  for (const [key, claimants] of claimantsByKey) {
    if (claimants.length > 1) {
      const winner = claimants[0] as ServiceConfig;
      ambiguous.set(key, {
        warning: {
          bindingKind,
          key,
          chosenServiceId: winner.serviceId,
          candidateServiceIds: claimants.map((c) => c.serviceId),
        },
        warned: false,
      });
    }
  }
  return ambiguous;
}

/**
 * F4: reports `candidate`'s ambiguity at most once (F3), and only for a
 * `resolution` that actually bound — an ambiguity behind a deployment that
 * I-1 excluded never produced the binding the warning would claim, so it
 * must not be reported at all (the log would otherwise assert a
 * `chosenServiceId` for a resolve that returned nothing).
 */
export function reportAmbiguityIfBound(
  candidate: AmbiguousBindingCandidate | undefined,
  resolution: ServiceIdentityResolution,
  onAmbiguousBinding: AmbiguousBindingWarner | undefined,
): void {
  if (candidate === undefined || candidate.warned || resolution.kind !== "bound") {
    return;
  }
  candidate.warned = true;
  onAmbiguousBinding?.(candidate.warning);
}
