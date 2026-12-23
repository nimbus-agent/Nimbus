/** `registry.install`: its parameters and wiring, the verified install, and what it answers or refuses with. */

import { RegistryError } from "@nimbus-dev/registry-format";
import { installedConnectorRequirementStatuses } from "../../extensions/connector-requirements.ts";
import { accessEvidence, approvalFields } from "../../extensions/extension-evidence.ts";
import {
  ExtensionInstallNotApprovedError,
  installedKindOf,
  isPromotedInstall,
  reportIncompleteRollback,
} from "../../extensions/install-from-local.ts";
import {
  type InstallFromRegistryRequest,
  installFromRegistry,
} from "../../extensions/registry/install-from-registry.ts";
import { TrustBlockError } from "../../extensions/trust/trust-blocks.ts";
import { freshenTrustFeed, trustFeedNote } from "../../extensions/trust/trust-freshen.ts";
import { scrubbedPino } from "../../platform/gateway-log-file.ts";
import type { NimbusVault } from "../../vault/index.ts";
import { emitGatewayEvent } from "../gateway-events.ts";
import { RpcMethodError } from "../server/rpc-error.ts";
import { FINGERPRINT_RE, invalidParams, requireFetch, stringParam } from "./params.ts";
import type { Hit, RegistryFetchBag, RegistryOwnerGate, RegistryRpcOptions } from "./types.ts";

const registryRpcLog = scrubbedPino({
  name: "registry-rpc",
  level: process.env["NIMBUS_LOG_LEVEL"] ?? "info",
});

/** `registry.install`'s parameters: the id, then the optional registry, version and channel. */
function installParams(rec: Record<string, unknown> | undefined): {
  id: string;
  registry: string | undefined;
  version: string | undefined;
  channel: "stable" | "beta" | undefined;
  acceptPublisherKey: string | undefined;
} {
  const id = stringParam(rec, "id");
  const registry = rec?.["registry"] === undefined ? undefined : stringParam(rec, "registry");
  const version = rec?.["version"] === undefined ? undefined : stringParam(rec, "version");
  const channel = rec?.["channel"];
  if (channel !== undefined && channel !== "stable" && channel !== "beta") {
    throw invalidParams("channel must be stable or beta");
  }
  const accept = rec?.["acceptPublisherKey"];
  if (accept !== undefined && (typeof accept !== "string" || !FINGERPRINT_RE.test(accept))) {
    throw invalidParams("acceptPublisherKey must be a 32-hex-character key fingerprint");
  }
  return { id, registry, version, channel, acceptPublisherKey: accept };
}

/** What `registry.install` needs wired: the owner's HITL gate, the fetch bag, an extensions dir and Vault. */
function installDeps(o: RegistryRpcOptions): {
  ownerGate: RegistryOwnerGate;
  fetch: RegistryFetchBag;
  extensionsDir: string;
  vault: NimbusVault;
} {
  const ownerGate = o.ownerGate;
  if (ownerGate === undefined) {
    throw new RpcMethodError(-32603, "registry.install requires the owner's HITL gate");
  }
  const fetch = requireFetch(o.fetch);
  if (o.extensionsDir === undefined || o.extensionsDir.trim() === "" || o.vault === undefined) {
    throw new RpcMethodError(
      -32603,
      "Gateway is not configured with an extensions directory and Vault",
    );
  }
  return { ownerGate, fetch, extensionsDir: o.extensionsDir, vault: o.vault };
}

/** The request `installFromRegistry` takes: the id, plus each selector the caller gave. */
function installRequestOf(
  id: string,
  given: {
    [K in keyof Omit<InstallFromRegistryRequest, "id">]-?:
      | InstallFromRegistryRequest[K]
      | undefined;
  },
): InstallFromRegistryRequest {
  const { registry, version, channel, acceptPublisherKey } = given;
  return {
    id,
    ...(registry !== undefined && { registry }),
    ...(version !== undefined && { version }),
    ...(channel !== undefined && { channel }),
    ...(acceptPublisherKey !== undefined && { acceptPublisherKey }),
  };
}

/**
 * The error a failed registry install is thrown as, after the failure is announced. A rollback
 * that left packages behind is warned and named in the refusal (never swallowed).
 */
function installRefusal(o: RegistryRpcOptions, id: string, e: unknown): unknown {
  const note = reportIncompleteRollback(o.logger ?? registryRpcLog, id, e);
  const message = `${e instanceof Error ? e.message : String(e)}${note}`;
  emitGatewayEvent("extension.stateChanged", {
    extensionId: id,
    action: "install",
    ok: false,
    error: message,
  });
  // A trust block (I48) is a registry-class refusal like the others, not invalid params.
  if (e instanceof RegistryError || e instanceof TrustBlockError) {
    // As `dispatchRegistryRpc` maps it, with the note on the message.
    return note === "" ? e : new RpcMethodError(-32000, message);
  }
  if (e instanceof RpcMethodError) {
    return note === "" ? e : new RpcMethodError(e.rpcCode, message, e.rpcData);
  }
  // A refusal AFTER the owner was involved is internal-class, like `extension.install`'s.
  return new RpcMethodError(
    e instanceof ExtensionInstallNotApprovedError ? -32603 : -32602,
    message,
  );
}

/** The result of a landed registry install: the root and each dependency it added. */
function installedValue(
  o: RegistryRpcOptions,
  installed: Exclude<Awaited<ReturnType<typeof installFromRegistry>>, { promoted?: unknown }>,
  connectorRequirements: unknown,
) {
  return {
    id: installed.id,
    version: installed.version,
    sourceRegistry: installed.sourceRegistry,
    rootFingerprint: installed.rootFingerprint,
    publisher: installed.publisher,
    installPath: installed.installPath,
    treeDigest: installed.treeDigest,
    kind: installedKindOf(o.db, installed.id),
    dependencies: installed.dependencies.map((d) => ({
      ...d,
      kind: installedKindOf(o.db, d.id),
    })),
    ...(connectorRequirements === undefined ? {} : { connectorRequirements }),
  };
}

export async function handleInstall(
  rec: Record<string, unknown> | undefined,
  o: RegistryRpcOptions,
): Promise<Hit> {
  const { id, registry, version, channel, acceptPublisherKey } = installParams(rec);
  const { ownerGate, fetch, extensionsDir, vault } = installDeps(o);
  // Fresh before acting (I48): a revocation published since the last hourly fetch should refuse
  // this install. Unreachable: proceed on stored state and tell the owner how old it is.
  const note = trustFeedNote(await freshenTrustFeed(o.trustFeed, o.db, Date.now()));
  let installed: Awaited<ReturnType<typeof installFromRegistry>>;
  try {
    installed = await installFromRegistry(
      {
        db: o.db,
        extensionsDir,
        vault,
        fetch,
        ...(o.continuityTable === undefined ? {} : { continuityTable: o.continuityTable }),
        ...(o.requirementStatuses === undefined
          ? {}
          : { requirementStatuses: o.requirementStatuses }),
        // The same HITL action as a local install; the request now also names the registry.
        approve: (request) =>
          ownerGate({
            type: "extension.install",
            payload: {
              ...request,
              ...approvalFields(
                accessEvidence(o.evidence, request.planPermissions ?? request.permissions),
              ),
              ...(note === undefined ? {} : { trustFeedNote: note }),
            },
          }),
      },
      installRequestOf(id, { registry, version, channel, acceptPublisherKey }),
    );
    if (!isPromotedInstall(installed)) {
      emitGatewayEvent("extension.stateChanged", {
        extensionId: installed.id,
        action: "install",
        ok: true,
      });
    }
  } catch (e) {
    throw installRefusal(o, id, e);
  }
  // A dependency kept by an explicit install: nothing was fetched or installed, only its marker moved.
  if (isPromotedInstall(installed)) {
    return {
      kind: "hit",
      value: {
        id: installed.id,
        version: installed.version,
        promoted: true,
        ...(installed.sourceRegistry === undefined
          ? {}
          : { sourceRegistry: installed.sourceRegistry, channel: installed.channel }),
      },
    };
  }
  // After the install has landed, and outside its error handling: the root and every dependency
  // this install added, each read from its installed copy. This never throws, and a failure only
  // leaves the field out — requirement status never fails an install or reports it as failed.
  const connectorRequirements = await installedConnectorRequirementStatuses(
    {
      db: o.db,
      vault,
      ...(o.continuityTable === undefined ? {} : { continuityTable: o.continuityTable }),
    },
    [installed.id, ...installed.dependencies.map((d) => d.id)],
    o.requirementStatuses,
  );
  return { kind: "hit", value: installedValue(o, installed, connectorRequirements) };
}
