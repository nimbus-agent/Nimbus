/** The shape of `.github/release-train.json` and its reader. */

import { isRecord } from "../_gh-audit.ts";

export interface ChannelSpec {
  kind: "brew" | "scoop" | "linux" | "winget";
  repo?: string;
  path?: string;
  /** linux only: the served apt `Packages` index. */
  url?: string;
  package?: string;
  wingetRepo?: string;
}
export interface TrainSpec {
  name: string;
  source: {
    manifestRepo: string;
    manifestFile: string;
    manifestKey: string;
    releaseAsset: string;
  };
  channels: ChannelSpec[];
}
export interface ConsumerSpec {
  repo: string;
  lockfile: string;
}
export interface PackageSpec {
  name: string;
  npm: string;
  repo: string;
  /** Anchored regex with ONE capture group holding the bare version. */
  tagPattern: string;
  consumers: ConsumerSpec[];
}
export interface TrainManifest {
  graceHours: number;
  trains: TrainSpec[];
  packages: PackageSpec[];
}

export function loadTrainManifest(json: string): TrainManifest {
  const parsed: unknown = JSON.parse(json);
  if (
    !isRecord(parsed) ||
    typeof parsed["graceHours"] !== "number" ||
    !Array.isArray(parsed["trains"])
  ) {
    throw new Error("release-train.json: expected { graceHours: number, trains: [...] }");
  }
  // `packages` is optional on disk but always an array in memory, so callers
  // never branch on undefined. A present-but-wrong-shaped value is a hard error
  // rather than a silent empty list, which would make the Phase 2 edges vanish.
  const pkgs = parsed["packages"];
  if (pkgs !== undefined && !Array.isArray(pkgs)) {
    throw new Error("release-train.json: `packages` must be an array when present");
  }
  return { ...(parsed as unknown as TrainManifest), packages: (pkgs ?? []) as PackageSpec[] };
}
