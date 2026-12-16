// Phase 12 slice 3: the sandbox policies of the two Trivy children (ruling T2 + the Task 3.0
// outcome). Pure builders, shared by `connectors/trivy/trivy-preflight.ts` (readiness asks the
// sandbox whether it can confine each shape) and the runner that spawns them. Both children write
// nothing (`write: []`; the only write area is the empty per-run home a runner makes of `cwd`); only
// the download child has a network, and only Trivy's documented OCI registries.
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
 * The read grant for the Trivy binary itself: the file on POSIX, nothing on Windows. The same rule
 * as the iac runners' `installReads` (`iac-runner/iac-install-reads.ts`): a Windows grant on a file
 * under `C:\Program Files` (an MSI or machine-scope winget install) or `C:\ProgramData` (Chocolatey)
 * fails in the helper, which would fail every spawn, and the image loads without one.
 */
export function trivyBinaryReads(binary: string, platform: NodeJS.Platform): string[] {
  return platform === "win32" ? [] : [binary];
}

/**
 * The scan child: no network; reads the binary (POSIX only, {@link trivyBinaryReads}), the
 * gateway-owned database cache, and (once known) the repository being scanned.
 */
export function trivyScanPolicy(args: {
  readonly runId: string;
  readonly binary: string;
  readonly cacheDir: string;
  readonly platform: NodeJS.Platform;
  readonly repo?: string;
}): SandboxPolicy {
  const read = [...trivyBinaryReads(args.binary, args.platform), args.cacheDir];
  if (args.repo !== undefined) read.push(args.repo);
  return {
    id: `${TRIVY_POLICY_PREFIX}${args.runId}`,
    permissions: { network: [], filesystem: { read, write: [] } },
  };
}

/** The database download child: the four registry hosts; reads only the binary (POSIX only). */
export function trivyDownloadPolicy(args: {
  readonly runId: string;
  readonly binary: string;
  readonly platform: NodeJS.Platform;
}): SandboxPolicy {
  return {
    id: `${TRIVY_POLICY_PREFIX}${args.runId}`,
    permissions: {
      network: [...TRIVY_DOWNLOAD_HOSTS],
      filesystem: { read: trivyBinaryReads(args.binary, args.platform), write: [] },
    },
  };
}

/** The scan shape as readiness asks about it (no repository yet). */
export function trivyScanPolicyForPreflight(
  binary: string,
  cacheDir: string,
  platform: NodeJS.Platform,
): SandboxPolicy {
  return trivyScanPolicy({ runId: "preflight", binary, cacheDir, platform });
}

/** The download shape as readiness asks about it. */
export function trivyDownloadPolicyForPreflight(
  binary: string,
  platform: NodeJS.Platform,
): SandboxPolicy {
  return trivyDownloadPolicy({ runId: "preflight", binary, platform });
}
