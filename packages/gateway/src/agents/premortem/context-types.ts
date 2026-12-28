/** What a pre-mortem run is handed. */

import type { Database } from "bun:sqlite";
import type { ServiceIdentityResolver } from "../../metrics/service-identity.ts";
import type { SynthesisRunner } from "../_lib/synthesis-llm.ts";

export type PremortemContext = {
  db: Database;
  notify: (method: string, params: unknown) => void;
  sessionId: string;
  runner?: SynthesisRunner;
  /**
   * Resolved by the caller from `[metrics.dora.<id>]` / `[ci.service.<id>]`
   * (`buildServiceIdentityResolver(loadServiceConfigsOrDegrade(...))`,
   * mirroring `platform/assemble.ts`'s own wiring) so this module keeps no
   * config-file dependency, matching `decisions.ts`'s `defaultMinConfidence`.
   * Absent (or a repo that resolves to nothing) means incident coupling is
   * reported as a named gap, never a fabricated `0` — see
   * `countIncidentCoupledEpics`.
   */
  resolveServiceId?: ServiceIdentityResolver;
};
