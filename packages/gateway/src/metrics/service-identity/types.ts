/** What service identity resolution reads and reports. Types only. */

/**
 * The subset of an indexed item the resolver needs. Mirrors
 * `SyncContext["resolveServiceId"]`'s parameter shape (`sync/types.ts`) —
 * kept as a local type here so this module stays dependency-light and
 * trivially unit-testable in isolation from the sync layer.
 */
export type ServiceIdentityItem = {
  readonly service: string;
  readonly type: string;
  readonly metadata: Record<string, unknown>;
};

/**
 * F1: a bare `undefined` cannot distinguish "the deploy-environment gate
 * explicitly excluded this item" from "nothing in the config map claims it
 * at all" — and that ambiguity is exactly what let a gate-excluded preview
 * deployment's `undefined` get silently re-bound by the graph populator's
 * `?? stringField(row.metadata, "service")` fallback. The three cases are
 * now distinguishable:
 *   - `bound`    — a `ServiceConfig` claimed this item and it passed I-1's
 *                  deploy-environment gate (or the gate doesn't apply).
 *   - `excluded` — a `ServiceConfig` claimed this item but I-1 excluded it
 *                  (non-prod environment, or F2's no-signal fail-closed
 *                  case). The caller MUST bind nothing — never fall back.
 *   - `unknown`  — nothing in the config map claims this item. The caller
 *                  may still fall back to `metadata.service`, unchanged.
 */
export type ServiceIdentityResolution =
  | { readonly kind: "bound"; readonly serviceId: string }
  | { readonly kind: "excluded" }
  | { readonly kind: "unknown" };

export type ServiceIdentityResolver = (item: ServiceIdentityItem) => ServiceIdentityResolution;

/** M-2: reported when two `ServiceConfig`s both claim the same binding key —
 * the resolver still picks deterministically (first by config-map iteration
 * order, same as before), this only makes the ambiguity observable. */
export type AmbiguousBindingWarning = {
  readonly bindingKind:
    | "pagerduty_service_id"
    | "repo_urn"
    | "jsm_alert_tag"
    | "alert_service"
    | "cloudwatch_alarm"
    | "sentry_project"
    | "data_model_glob";
  readonly key: string;
  readonly chosenServiceId: string;
  readonly candidateServiceIds: readonly string[];
};

export type AmbiguousBindingWarner = (warning: AmbiguousBindingWarning) => void;

/**
 * F3: one entry per binding key that more than one `ServiceConfig` claims.
 * `winner` mirrors the deterministic pick the resolution loop below makes
 * (first by `configs` iteration order). `warned` is mutated at most once —
 * ambiguity is a static property of the config map, so the decision to
 * report it is made once per key for the resolver's whole lifetime, not
 * once per item that happens to hit it (see F3 at the call sites below).
 */
export type AmbiguousBindingCandidate = {
  readonly warning: AmbiguousBindingWarning;
  warned: boolean;
};
