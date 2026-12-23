import { realpathSync } from "node:fs";

import { findProtectedOverlap } from "../../util/path-overlap.ts";
import type { SandboxPolicy } from "./sandbox-policy.ts";

/**
 * Host folders every Linux sandbox child can read whatever its policy says (`linux/bwrap-argv.ts`
 * binds them). Nothing secret may live under one, because no policy check would see it.
 * `hidden-paths.test.ts` fails when the bwrap arguments bind a host folder missing here.
 */
export const ALWAYS_BOUND_ROOTS: readonly string[] = [
  "/usr",
  "/etc",
  "/bin",
  "/sbin",
  "/lib",
  "/lib32",
  "/lib64",
  "/libx32",
];

/** Paths no sandboxed child may be given: the sealed vault's folder and its key file (I71). */
const hidden = new Set<string>();

/** Process-wide on purpose: every spawn in the gateway must see them, whoever builds the policy. */
export function hidePathsFromSandbox(paths: readonly string[]): void {
  for (const p of paths) hidden.add(p);
}

export function resetHiddenPathsForTests(): void {
  hidden.clear();
}

function realOrSame(p: string): string {
  try {
    return realpathSync(p);
  } catch {
    return p;
  }
}

/** The first filesystem grant or working directory that would show a hidden path, or `undefined`. */
export function exposesHiddenPath(
  policy: Pick<SandboxPolicy, "permissions">,
  cwd: string,
): string | undefined {
  if (hidden.size === 0) return undefined;
  const { read, write } = policy.permissions.filesystem;
  const roots = [...hidden];
  return [cwd, ...read, ...write].find((grant) =>
    [grant, realOrSame(grant)].some(
      (p) => findProtectedOverlap(p, roots, process.platform, realOrSame) !== undefined,
    ),
  );
}

/** Refuses the spawn. Names the grant and never the key file's path. */
export function assertHiddenPathsStayHidden(
  policy: Pick<SandboxPolicy, "permissions">,
  cwd: string,
): void {
  const grant = exposesHiddenPath(policy, cwd);
  if (grant !== undefined) {
    throw new Error(
      `refusing to spawn: the folder ${grant} would show the child the sealed vault or its key`,
    );
  }
}
