// Phase 12 slice 3: the sandbox policies of the two Trivy children (ruling T2 + the Task 3.0
// outcome). Pure builders, shared by `connectors/trivy/trivy-preflight.ts` (readiness asks the
// sandbox whether it can confine each shape) and, in Task 3.2, the runner that spawns them. Both
// children write nothing (`write: []`; the only write area is the empty per-run home a runner makes
// of `cwd`); only the download child has a network, and only Trivy's documented OCI registries.
import type { SandboxPolicy } from "../../platform/sandbox/sandbox-policy.ts";

export const TRIVY_POLICY_PREFIX = "com.nimbus.trivy.";

/** The hosts `trivy fs --download-db-only` reaches (Task 3.0, Trivy 0.77.0; no others needed). */
export const TRIVY_DOWNLOAD_HOSTS: readonly string[] = Object.freeze([
  "mirror.gcr.io",
  "ghcr.io",
  "pkg-containers.githubusercontent.com",
  "googlecode.l.googleusercontent.com",
]);

/**
 * The scan child: no network; reads the binary, the gateway-owned database cache, and (once known)
 * the repository being scanned.
 */
export function trivyScanPolicy(args: {
  readonly runId: string;
  readonly binary: string;
  readonly cacheDir: string;
  readonly repo?: string;
}): SandboxPolicy {
  const read = [args.binary, args.cacheDir];
  if (args.repo !== undefined) read.push(args.repo);
  return {
    id: `${TRIVY_POLICY_PREFIX}${args.runId}`,
    permissions: { network: [], filesystem: { read, write: [] } },
  };
}

/** The database download child: the four registry hosts; reads only the binary. */
export function trivyDownloadPolicy(args: {
  readonly runId: string;
  readonly binary: string;
}): SandboxPolicy {
  return {
    id: `${TRIVY_POLICY_PREFIX}${args.runId}`,
    permissions: {
      network: [...TRIVY_DOWNLOAD_HOSTS],
      filesystem: { read: [args.binary], write: [] },
    },
  };
}

/** The scan shape as readiness asks about it (no repository yet). */
export function trivyScanPolicyForPreflight(binary: string, cacheDir: string): SandboxPolicy {
  return trivyScanPolicy({ runId: "preflight", binary, cacheDir });
}

/** The download shape as readiness asks about it. */
export function trivyDownloadPolicyForPreflight(binary: string): SandboxPolicy {
  return trivyDownloadPolicy({ runId: "preflight", binary });
}
