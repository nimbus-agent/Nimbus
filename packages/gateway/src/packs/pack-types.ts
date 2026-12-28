/** What the pack methods are built from, and the shape `pack.list` answers. */

import type { RolePackManifest } from "@nimbus-dev/registry-format";
import type { SkippedPack } from "../config/layered-config.ts";
import type { SourceMapEntry } from "../sources/source-mapping.ts";
import type { PackLayerStore } from "./pack-layer-store.ts";
export type PackDeps = {
  readonly store: PackLayerStore;
  /** For the layered reader (`config explain`'s data) and the running profile. */
  readonly configDir: string;
  readonly bundled: ReadonlyMap<string, RolePackManifest>;
  readonly isProduction: () => boolean;
  readonly isConfigured: (serviceId: string) => Promise<boolean>;
  readonly connectorIds: ReadonlySet<string>;
  readonly agentNames: ReadonlySet<string>;
  readonly now: () => Date;
};

export type PackListResult = {
  readonly profile: string;
  readonly installed: readonly {
    id: string;
    name: string;
    version: string;
    source: "bundled" | "file";
    updateAvailable: boolean;
    bundledVersion?: string;
    versionUnknown?: true;
    /** Agents the installed record's defaults make visible, normalised; `[]` when unreadable. */
    visibleAgents: readonly string[];
    /** The `[sources] map` entries the installed record's defaults add; `[]` when unreadable. */
    sourceMappings: readonly SourceMapEntry[];
    /** The installed record's role tags (onboarding matches on these); `[]` when unreadable. */
    roles: readonly string[];
    /** The installed record's suggested connectors, in manifest order; `[]` when unreadable. */
    suggestedConnectors: readonly string[];
  }[];
  readonly available: readonly {
    id: string;
    name: string;
    version: string;
    description: string;
    roles: readonly string[];
    suggestedConnectors: readonly string[];
    /** The agents the bundled manifest's defaults make visible (what the desktop's pack step shows). */
    visibleAgents: readonly string[];
  }[];
  readonly skipped: readonly SkippedPack[];
  readonly listError?: string;
};
