// The result types of `config explain`, kept apart so `config-explain.ts` stays within its size
// budget. `config-explain.ts` re-exports them; import them from there.

import type { ProfileSource } from "./active-profile.ts";
import type { SnapshotLayer } from "./layered-config.ts";
import type { LayerRef } from "./layered-merge.ts";

export type ExplainSource =
  | { readonly kind: "layer"; readonly layer: LayerRef }
  | { readonly kind: "env"; readonly envVar: string };

export type ExplainEntry = {
  readonly path: string;
  readonly value: string;
  readonly source: ExplainSource;
  readonly shadowed: readonly { readonly source: ExplainSource; readonly value: string }[];
};

export type ExplainResult = {
  readonly runningProfile: string;
  /** Where the running name came from; a restart re-resolves only a marker/default profile. */
  readonly runningProfileSource: ProfileSource;
  readonly markerProfile: string;
  readonly layers: readonly SnapshotLayer[];
  readonly entries: readonly ExplainEntry[];
  readonly blocks?: readonly {
    readonly header: string;
    readonly layer: LayerRef;
    readonly entries: readonly ExplainEntry[];
  }[];
  readonly policyMayRestrict: boolean;
  readonly sectionFallback?: string;
  readonly notes: readonly string[];
};
