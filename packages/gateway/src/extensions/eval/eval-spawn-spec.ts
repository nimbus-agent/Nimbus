import type { SandboxPermissions } from "@nimbus-dev/registry-format";

import type { ServerSpec } from "../../connectors/lazy-mesh/slot.ts";
import { wrapServerSpecInCwd } from "../../connectors/lazy-mesh/wrap-server-spec.ts";
import type { RuntimeLayout } from "../../platform/runtime-layout.ts";
import type { SandboxPolicy } from "../../platform/sandbox/sandbox-policy.ts";
import { extensionEntryCommand } from "../extension-launch-command.ts";
import { wrapHandshakeSpec } from "../handshake-spec.ts";
import { extensionProcessEnv } from "../spawn-env.ts";

/** A verified package staged for an eval: the code under test, never an installed extension. */
export interface EvalStagedPackage {
  readonly serviceId: string;
  readonly version: string;
  readonly stagePath: string;
  readonly entryPath: string;
  /**
   * The manifest's `contractVersions`, from the parse `loadEvalPackage` verified; absent when the
   * package declares none, and then the spawn is exactly what it was before the handshake role.
   */
  readonly contractVersions?: readonly string[];
}

/** Zero reach: no network, no write, read = the runtime's own paths (a run with zero grants). */
function evalPermissions(runtimeReadPaths: readonly string[]): SandboxPermissions {
  return { network: [], filesystem: { read: [...runtimeReadPaths], write: [] } };
}

/** The policy an eval spawns under, for `canConfine` before a spawn. Id `eval.<serviceId>`. */
export function evalSandboxPolicy(
  serviceId: string,
  runtimeReadPaths: readonly string[],
): SandboxPolicy {
  return { id: `eval.${serviceId}`, permissions: evalPermissions(runtimeReadPaths) };
}

/**
 * The spawn for an eval of a staged package (extensions/eval): the same confinement as a run with
 * ZERO grants — no network, no credentials (`extensionProcessEnv({})`: baseline keys only), the
 * stage as the working directory — under the identity `eval.<serviceId>`, so it never shares an
 * `ext.` AppContainer profile. Not an I43 spawn path: it reads no Vault, no grant and no install.
 *
 * A package that declares `contractVersions` spawns that spec behind the `__nimbus-handshake` role,
 * labelled `eval.<serviceId>`. No reason file: an eval has no slot to read one back, and a refusal
 * already fails the listing, which the runtime reports as `ERR_EVAL_START_FAILED`.
 */
export function buildExtensionEvalSpawnSpec(
  s: EvalStagedPackage,
  deps: { runtimeReadPaths: readonly string[]; layout?: RuntimeLayout },
): ServerSpec {
  const { command, args } = extensionEntryCommand(s.entryPath, deps.layout);
  // Baseline keys only: an eval is handed no credential, by construction.
  const env = extensionProcessEnv({});
  const spec = wrapServerSpecInCwd(
    { command, args, env },
    {
      id: `eval.${s.serviceId}`,
      version: s.version,
      permissions: evalPermissions(deps.runtimeReadPaths),
      updateChannel: "stable",
    },
    s.stagePath,
  );
  if (s.contractVersions === undefined) return spec;
  return wrapHandshakeSpec(
    spec,
    { declared: s.contractVersions, label: `eval.${s.serviceId}` },
    deps.layout,
  );
}
