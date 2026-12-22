/** The populator's input row and the structural service-identity resolver it is handed. */

export type IndexedItemGraphInput = {
  id: string;
  service: string;
  type: string;
  title: string;
  bodyPreview: string | null;
  authorId: string | null;
  metadata: Record<string, unknown>;
};

/**
 * F1: structurally mirrors `metrics/service-identity.ts`'s
 * `ServiceIdentityResolution` — declared independently here (not imported)
 * for the same reason `ResolveServiceId` below is structural rather than an
 * import: `graph/` must stay free of a `metrics/` import (`audit:boundaries`
 * depends on this). `bound`/`excluded`/`unknown` are distinguished on
 * purpose: `excluded` (a `ServiceConfig` claimed the item but I-1/F2's
 * deploy-environment gate rejected it) must bind nothing, while `unknown`
 * (nothing in the config map claims the item at all) is the only case where
 * `syncTimelineEventGraph` may still fall back to `metadata.service`. A bare
 * `undefined` could not tell these apart, which is exactly what let a
 * gate-excluded preview deployment get silently re-bound via the
 * `metadata.service` fallback.
 */
export type ResolveServiceIdResult =
  | { readonly kind: "bound"; readonly serviceId: string }
  | { readonly kind: "excluded" }
  | { readonly kind: "unknown" };

/**
 * Matches `SyncContext["resolveServiceId"]` (`sync/types.ts`). Threaded down
 * to `syncTimelineEventGraph` only — every other populator branch keys off
 * `metadata.repo`/`metadata.channel`/etc, not a service-identity binding.
 */
export type ResolveServiceId = (item: {
  readonly service: string;
  readonly type: string;
  readonly metadata: Record<string, unknown>;
}) => ResolveServiceIdResult;
