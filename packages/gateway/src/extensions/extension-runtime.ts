import type { SandboxPermissions } from "@nimbus-dev/registry-format";

import { listExtensions } from "../automation/extension-store.ts";
import {
  type ExtensionManifestReader,
  indexServiceIdForCodeServer,
} from "../connectors/extension-sync/extension-identity.ts";
import type {
  ExtensionSlotSource,
  PreparedExtensionSpawn,
} from "../connectors/lazy-mesh/extension-slot-source.ts";
import type { ServerSpec } from "../connectors/lazy-mesh/slot.ts";
import { wrapServerSpecInCwd } from "../connectors/lazy-mesh/wrap-server-spec.ts";
import type { RuntimeLayout } from "../platform/runtime-layout.ts";
import { extensionStageRootFor } from "../platform/sandbox/sandbox-cwd.ts";
import {
  SANDBOX_OBSERVATION_FILE_ENV,
  SANDBOX_OBSERVATION_LABEL_ENV,
  type SandboxPolicy,
} from "../platform/sandbox/sandbox-policy.ts";
import { readCredentialEnv } from "./extension-credentials.ts";
import { extensionEntryCommand } from "./extension-launch-command.ts";
import type { ResolvedRunGrants } from "./extension-run-grants.ts";
import {
  type ExtensionStageDeps,
  removeBestEffort,
  type StagedExtensionForSpawn,
  stageVerifiedExtension,
} from "./extension-stage.ts";
import {
  handshakeReasonFileFor,
  readHandshakeReason,
  removeHandshakeReason,
} from "./handshake-reason-file.ts";
import { wrapHandshakeSpec } from "./handshake-spec.ts";
import type { ExtensionManifest } from "./manifest.ts";
import { observationPrefixFor } from "./observation/observation-ingest.ts";
import { ExtensionRunGrantError } from "./run-grant-error.ts";
import { listRunGrants } from "./run-grant-store.ts";
import { extensionProcessEnv } from "./spawn-env.ts";
import {
  readVerifiedExtensionForSpawn,
  type VerifiedExtensionDeps,
  type VerifiedExtensionForSpawn,
} from "./verified-extension.ts";

/**
 * The ONE place an extension's spawn is built (invariant I43 / static rule D33(a)). The sandbox
 * manifest is assembled fresh from the VERIFIED grants plus the runtime read paths, added here at
 * every spawn and never stored in the grant. The install path is NOT granted: the code runs from a
 * verified per-spawn copy, a fresh gateway-owned directory that the sandbox grants as the
 * working directory (`extension-stage.ts`).
 */
export function buildExtensionRuntimeManifest(
  v: VerifiedExtensionForSpawn,
  runtimeReadPaths: readonly string[],
): ExtensionManifest {
  return {
    id: `ext.${v.serviceId}`,
    version: v.version,
    permissions: extensionRuntimePermissions(v.grants, runtimeReadPaths),
    updateChannel: "stable",
  };
}

/** Granted reach plus the runtime's read paths — the ONE composition the spawn policy uses. */
function extensionRuntimePermissions(
  grants: ResolvedRunGrants,
  runtimeReadPaths: readonly string[],
): SandboxPermissions {
  return {
    network: [...grants.network],
    filesystem: {
      read: [...grants.read, ...runtimeReadPaths],
      write: [...grants.write],
    },
  };
}

/**
 * The sandbox policy an extension with these stored grants spawns under, for asking
 * `SandboxRunner.canConfine` BEFORE a spawn (the extension sync host's preflight). Built from the
 * same composition {@link buildExtensionRuntimeManifest} uses, so the question asked is about the
 * policy that spawns. Not a spawn path: it builds no spec and verifies nothing (I43 stays the spawn
 * path's job).
 */
export function extensionSpawnPolicyForGrants(
  serviceId: string,
  grants: ResolvedRunGrants,
  runtimeReadPaths: readonly string[],
): SandboxPolicy {
  return {
    // The id `buildExtensionRuntimeManifest` gives the spawn; it keys the AppContainer profile.
    id: `ext.${serviceId}`,
    permissions: extensionRuntimePermissions(grants, runtimeReadPaths),
  };
}

/**
 * The child's environment is `extensionProcessEnv(credentialEnv)` (I1): the fixed baseline plus
 * the credential values `prepareSpawn` read from the Vault for the VERIFIED credential mapping,
 * and nothing else. This is the only path a credential value takes to the child; it never travels
 * in argv or in the sandbox policy.
 *
 * The child runs with the STAGE as its working directory (`wrapServerSpecInCwd`), never the
 * per-policy leaf `wrapServerSpec` would derive: a leaf persists across spawns, a stage is created
 * for this spawn alone. The sandbox manifest id stays `ext.<serviceId>`, which is what keys the
 * Windows AppContainer profile.
 *
 * The observation channel (project 6) is the WRAPPER's, never the child's: the per-spawn prefix
 * and the `{ extensionId, version }` label go only through `wrapServerSpecInCwd`'s `wrapperEnv`,
 * which accepts nothing but wrapper-only keys, and the wrapper strips both before the child starts.
 * The prefix's directory is the gateway's own and is in no grant.
 */
export function buildExtensionSpawnSpec(
  v: StagedExtensionForSpawn,
  deps: {
    runtimeReadPaths: readonly string[];
    layout?: RuntimeLayout;
    /** env var -> value, from `readCredentialEnv` over the verified credentials. */
    credentialEnv: Readonly<Record<string, string>>;
    /** `<observationDir>/<serviceId>.<ms>.<8 hex>`, from `observationPrefixFor`. */
    observationPrefix: string;
  },
): ServerSpec {
  const { command, args } = extensionEntryCommand(v.entryPath, deps.layout);
  return wrapServerSpecInCwd(
    { command, args, env: extensionProcessEnv(deps.credentialEnv) },
    buildExtensionRuntimeManifest(v, deps.runtimeReadPaths),
    v.stagePath,
    observationWrapperEnv(deps.observationPrefix, v),
  );
}

/** The wrapper's observation keys: where to write, and the version that ran, as of this spawn. */
function observationWrapperEnv(prefix: string, v: StagedExtensionForSpawn): Record<string, string> {
  return {
    [SANDBOX_OBSERVATION_FILE_ENV]: prefix,
    [SANDBOX_OBSERVATION_LABEL_ENV]: JSON.stringify({
      extensionId: v.extensionId,
      version: v.version,
    }),
  };
}

export type ExtensionSlotSourceDeps = VerifiedExtensionDeps & {
  readonly sandboxDir: string;
  /**
   * `<dataDir>/extension-observations`: where each spawn's wrapper writes what its child's network
   * did. The gateway's own directory, never granted to an extension.
   */
  readonly observationDir: string;
  /**
   * `<dataDir>/extension-handshake`: where a declaring spawn's `__nimbus-handshake` role writes its
   * refusal token. The gateway's own directory, never under `sandboxDir` and in no grant. Optional:
   * without it a declaring spawn is still handshaken, but its refusal reads as a plain start failure.
   */
  readonly handshakeReasonDir?: string;
  /** A thunk so it is recomputed per spawn. */
  readonly runtimeReadPaths: () => readonly string[];
  readonly isConnectorAllowed: (serviceId: string) => boolean;
  readonly verify?: typeof readVerifiedExtensionForSpawn;
  /** Test seam for the manifest read behind the policy id; production reads the install tree. */
  readonly readManifest?: ExtensionManifestReader;
  /** Test seams for the staged copy; production passes none. */
  readonly stage?: ExtensionStageDeps;
};

export function createExtensionSlotSource(deps: ExtensionSlotSourceDeps): ExtensionSlotSource {
  const verify = deps.verify ?? readVerifiedExtensionForSpawn;
  // Org policy names the INDEX id (the legacy id for a bound extension, else the `ext_` id). Derived
  // from the installed manifest and the same continuity table the verifier binds with; a spawn is
  // still refused by the verifier (step 9) if that manifest was tampered with. Bound: the id is read
  // from the hash-checked on-disk manifest BEFORE verify, and an unreadable manifest falls back to
  // the ext_ id — so if it is unreadable here but readable at verify time, an allowlist naming only
  // the ext_ id admits the spawn (no wider than before index-id policy existed).
  const policyIdFor = (serviceId: string): string =>
    indexServiceIdForCodeServer(deps.db, serviceId, deps.continuityTable, deps.readManifest);
  return {
    isAllowed(serviceId) {
      return deps.isConnectorAllowed(policyIdFor(serviceId));
    },
    disabledExtensionIdFor(serviceId) {
      const grant = listRunGrants(deps.db).find((g) => g.service_id === serviceId);
      if (grant === undefined) return undefined;
      const row = listExtensions(deps.db).find((r) => r.id === grant.extension_id);
      return row !== undefined && row.enabled !== 1 ? row.id : undefined;
    },
    listServiceIds() {
      const enabled = new Set(
        listExtensions(deps.db)
          .filter((r) => r.enabled === 1)
          .map((r) => r.id),
      );
      return listRunGrants(deps.db)
        .filter((g) => enabled.has(g.extension_id))
        .map((g) => g.service_id)
        .sort((a, b) => a.localeCompare(b));
    },
    async prepareSpawn(serviceId) {
      const grant = listRunGrants(deps.db).find((g) => g.service_id === serviceId);
      if (grant === undefined) {
        throw new ExtensionRunGrantError(
          "ERR_EXTENSION_RUN_NOT_APPROVED",
          `no extension run approval carries service id "${serviceId}"`,
        );
      }
      const policyId = policyIdFor(serviceId);
      if (!deps.isConnectorAllowed(policyId)) {
        throw new ExtensionRunGrantError(
          "ERR_EXTENSION_RUN_POLICY",
          `organization policy does not allow ${policyId}`,
        );
      }
      const verified = await verify(grant.extension_id, deps);
      if (verified.serviceId !== serviceId) {
        throw new ExtensionRunGrantError(
          "ERR_EXTENSION_RUN_CHANGED",
          `${grant.extension_id}'s service id changed; approve it again`,
        );
      }
      // Values for exactly the credentials the verifier re-resolved and found equal to the approved
      // grant; a blank or missing Vault value is omitted, never passed as "". Read before staging,
      // so a Vault failure leaves no stage behind.
      const credentialEnv = await readCredentialEnv(deps.vault, verified.credentials);
      // The code runs from a verified copy in a fresh, gateway-owned stage that is also the
      // child's working directory. The copy is re-digested against the digest the verifier just
      // took, and a mismatch refuses RUN_TREE_CHANGED with no stage left behind.
      const staged = stageVerifiedExtension(
        verified,
        extensionStageRootFor(deps.sandboxDir, verified.serviceId),
        deps.stage,
      );
      const spec = buildExtensionSpawnSpec(staged, {
        runtimeReadPaths: deps.runtimeReadPaths(),
        observationPrefix: observationPrefixFor(deps.observationDir, staged.serviceId),
        credentialEnv,
      });
      return preparedSpawnFor(staged, spec, deps.handshakeReasonDir);
    },
  };
}

/**
 * The prepared spawn. A manifest that declares no `contractVersions` spawns `spec` exactly as built;
 * a declaring one spawns it behind the `__nimbus-handshake` role, labelled with the extension id,
 * and — when the gateway has a reason directory — with a fresh reason file the slot reads back
 * after a failed start (`readHandshakeRefusal`). The declaration is the one the verifier parsed
 * from the manifest it verified on THIS call, carried through the stage; nothing is re-read here.
 */
function preparedSpawnFor(
  staged: StagedExtensionForSpawn,
  spec: ServerSpec,
  handshakeReasonDir: string | undefined,
): PreparedExtensionSpawn {
  const ids = { extensionId: staged.extensionId, serviceId: staged.serviceId };
  const declared = staged.contractVersions;
  if (declared === undefined) {
    return { ...ids, spec, discard: () => removeBestEffort(staged.stagePath) };
  }
  const reasonFile =
    handshakeReasonDir === undefined ? undefined : reasonFileOrUnstage(handshakeReasonDir, staged);
  const wrapped = wrapHandshakeSpec(spec, {
    declared,
    label: staged.extensionId,
    ...(reasonFile === undefined ? {} : { reasonFile }),
  });
  if (reasonFile === undefined) {
    return { ...ids, spec: wrapped, discard: () => removeBestEffort(staged.stagePath) };
  }
  return {
    ...ids,
    spec: wrapped,
    discard: () => {
      removeBestEffort(staged.stagePath);
      removeHandshakeReason(reasonFile);
    },
    readHandshakeRefusal: () => readHandshakeReason(reasonFile),
  };
}

/** A fresh reason path; if its directory cannot be made, the spawn refuses with no stage left. */
function reasonFileOrUnstage(dir: string, staged: StagedExtensionForSpawn): string {
  try {
    return handshakeReasonFileFor(dir, staged.serviceId);
  } catch (e) {
    removeBestEffort(staged.stagePath);
    throw e;
  }
}
