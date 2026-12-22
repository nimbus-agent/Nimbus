/** The `[fleet]` settings and job shapes, their defaults and the error a refused one throws. */

export interface NimbusFleetToml {
  readonly enabled: boolean;
  readonly allowRemote: boolean;
  readonly remoteCallBudget: number;
  readonly minIdleSeconds: number;
  readonly requireAcPower: boolean;
  readonly retentionDays: number;
}

export type FleetJobParamValue = string | number;

export const SWEEP_KINDS = ["paths", "services", "symbols", "terms"] as const;
export type SweepKind = (typeof SWEEP_KINDS)[number];

export interface FleetJobSweepToml {
  readonly kind: SweepKind;
  readonly maxSubjects: number;
  readonly pathPrefix: string | null;
}

export interface NimbusFleetJobToml {
  readonly name: string;
  readonly agent: string;
  readonly intervalSeconds: number;
  readonly params: Readonly<Record<string, FleetJobParamValue>>;
  readonly digestMinDelta: number;
  readonly sweep: FleetJobSweepToml | null;
}

export const DEFAULT_FLEET_CONFIG: NimbusFleetToml = Object.freeze({
  enabled: false,
  allowRemote: false,
  remoteCallBudget: 0,
  minIdleSeconds: 900,
  requireAcPower: true,
  retentionDays: 14,
});

export class FleetConfigError extends Error {}
