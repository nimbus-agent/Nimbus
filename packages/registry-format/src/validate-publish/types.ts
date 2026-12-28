/** What a publish check is given and what it answers. */

import type { RegistryChannel } from "../index-format.ts";
import type { SandboxPermissions } from "../permissions-validator.ts";

/** `nimbus-registry.json`: the registry's own rules. */
export interface RegistryConfig {
  format: 1;
  requirePublisherNamespace: boolean;
}

/** What a publish adds under `extensions/<dirId>/<dirVersion>/`, as raw bytes. */
export interface PublishCandidate {
  dirId: string;
  dirVersion: string;
  /** The committed `manifest.json`. */
  manifestBytes: Uint8Array;
  /** The committed `package.tgz`. */
  packageBytes: Uint8Array;
  /** The committed `publish-request.json`. */
  publishRequestBytes: Uint8Array;
}

/** Everything an index entry and a reviewer summary need about an accepted candidate. */
export interface PublishVerdict {
  id: string;
  version: string;
  channel: RegistryChannel;
  name: string;
  publisher: { id: string; key: string };
  entryHash: string;
  manifestSha256: string;
  packageSha256: string;
  packageSizeBytes: number;
  /** True when the id is not in the signed index yet — a reviewer must look harder. */
  newId: boolean;
  /**
   * True when the package holds at least one suite file (`evals/<name>.eval.json`, from the
   * inspected file list): the registry must then score it before signing, so `score`, `check` and
   * `sign` read this, never re-derive it. Fixtures alone under `evals/` do not count.
   */
  readonly hasEvals: boolean;
  /**
   * True when the manifest is `kind: "starter-pack"`: it never runs, so it has no baseline and no
   * eval to score; the registry reads this, never re-derives it.
   */
  readonly starterPack: boolean;
  /** The manifest's declared sandbox permissions, as the gateway parses them. */
  permissions: SandboxPermissions;
  /** The manifest's well-formed `repository` (`owner/repo`), when it declares one (provenance). */
  repository?: string;
  /** True when the manifest declares a `repository` that is not `owner/repo` (ignored, not refused). */
  repositoryIgnored?: true;
}

export interface PublishRequest {
  id: string;
  version: string;
  channel: RegistryChannel;
  publisherFingerprint: string;
}
