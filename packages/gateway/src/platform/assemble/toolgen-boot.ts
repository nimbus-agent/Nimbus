// Runtime tool generation's part of the gateway's start (I39, I40, I60): the boot sweeps of what an earlier
// process left behind, the one registry and broker, the owner's `toolgen.*` context, the model's door to
// saved tools, and the two approval prompts.

import type { Database } from "bun:sqlite";
import { randomUUID } from "node:crypto";
import { lookup } from "node:dns/promises";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import type { Logger } from "pino";
import { loadNimbusToolGenerationFromConfigDir } from "../../config/nimbus-toml.ts";
import { appendAuditEntry } from "../../db/audit-chain.ts";
import { resolveRuntimeById } from "../../exec/exec-runtimes.ts";
import type { LocalIndex } from "../../index/local-index.ts";
import type { createIpcServer } from "../../ipc/index.ts";
import type { LlmRegistry } from "../../llm/registry.ts";
import type { PolicyGate } from "../../policy/policy-gate.ts";
import { reconcileSavedToolsOrWarn } from "../../toolgen/toolgen-boot-reconcile.ts";
import { ToolgenBroker } from "../../toolgen/toolgen-broker.ts";
import { spawnGeneratedTool } from "../../toolgen/toolgen-client.ts";
import { assertToolConfinement } from "../../toolgen/toolgen-confinement.ts";
import { toolgenConsent, toolgenSaveConsent } from "../../toolgen/toolgen-consent-broker.ts";
import { sweepToolgenCredentialsOrWarn } from "../../toolgen/toolgen-credential-sweep.ts";
import { deleteCredentialsForTool, readToolCredential } from "../../toolgen/toolgen-credentials.ts";
import { createDraftToolClosure } from "../../toolgen/toolgen-draft.ts";
import {
  createToolgenDraftLlm,
  createToolgenDraftRouteProbe,
} from "../../toolgen/toolgen-draft-llm.ts";
import type { ToolgenGateDeps } from "../../toolgen/toolgen-gate.ts";
import { createEndpointFinder } from "../../toolgen/toolgen-grounding.ts";
import { invokeSavedTool, type ToolgenInvokeDeps } from "../../toolgen/toolgen-invoke-gate.ts";
import { TOOLGEN_SIGNING_PUBKEY } from "../../toolgen/toolgen-keypair.ts";
import {
  pinReadVerified,
  type ToolgenModelDoorSource,
  type ToolgenModelPin,
} from "../../toolgen/toolgen-model-door.ts";
import { ToolgenRegistry } from "../../toolgen/toolgen-registry.ts";
import type { ToolgenSaveDeps } from "../../toolgen/toolgen-save-gate.ts";
import { getSavedTool } from "../../toolgen/toolgen-saved-repo.ts";
import {
  loadSavedToolsIntoRegistry,
  savedToolSpawnPolicy,
  spawnSavedTool,
} from "../../toolgen/toolgen-saved-spawn.ts";
import {
  readVerifiedSavedTool,
  removeSavedTool,
  rewriteSavedToolScript,
  savedToolDir,
} from "../../toolgen/toolgen-saved-store.ts";
import {
  removeToolScript,
  toolScriptDir,
  writeToolScript,
} from "../../toolgen/toolgen-script-store.ts";
import {
  CLI_TOOLGEN_SESSION_ID,
  ERR_TOOLGEN_MODEL_ACCESS_WITHDRAWN,
  ERR_TOOLGEN_NOT_SAVED,
  ERR_TOOLGEN_PUBKEY_UNAVAILABLE,
  ToolgenError,
} from "../../toolgen/toolgen-types.ts";
import type { NimbusVault } from "../../vault/nimbus-vault.ts";
import type { PlatformPaths } from "../paths.ts";
import { sandboxCwdFor } from "../sandbox/sandbox-cwd.ts";
import type { SandboxRunner } from "../sandbox/sandbox-runner.ts";
import { asBroadcastParams, type IpcBroadcaster } from "./federation-boot.ts";
import {
  createBindToolCredentials,
  createRevokeToolCredentials,
} from "./toolgen-credential-wiring.ts";

export interface ToolgenBoot {
  /** The one registry; `gateway-main.ts`'s shutdown drains it. */
  readonly toolgenRegistry: ToolgenRegistry;
  readonly toolgenModelDoor: ToolgenModelDoorSource;
  /** The IPC server exists: the create and the save prompt reach the owner. */
  bindIpc(ipc: IpcBroadcaster): void;
}

export async function bootToolgen(args: {
  readonly db: Database;
  readonly vault: NimbusVault;
  readonly paths: PlatformPaths;
  readonly policyGate: Pick<PolicyGate, "enforced" | "governanceIntended" | "status">;
  readonly sandboxRunner: SandboxRunner;
  readonly syncLogger: Logger;
  readonly llmRegistry: Pick<LlmRegistry, "llmRouter">;
  readonly localIndex: Pick<LocalIndex, "searchRankedAsync">;
  readonly ipcOpts: Pick<Parameters<typeof createIpcServer>[0], "toolgenRpcCtx">;
}): Promise<ToolgenBoot> {
  const {
    db,
    vault,
    paths,
    policyGate,
    sandboxRunner,
    syncLogger,
    llmRegistry,
    localIndex,
    ipcOpts,
  } = args;
  // I39 (S2 runtime tool generation): the sandboxed, owner-approved, session-ephemeral tool
  // registration surface. DEFAULT OFF -- `enabled` is read from `[tool_generation]`, and
  // `createGeneratedTool` refuses before consent when it is false, so wiring the ctx
  // unconditionally does not enable anything. The org-policy half is read LAZILY through
  // `policyGate.enforced()` rather than snapshotted here, so a policy installed after boot
  // tightens the next registration rather than the next restart -- the same shape as execRpcCtx
  // and computerRpcCtx.
  //
  // Boot-time sweep (Task 5): a generated tool is ephemeral by construction, and its Vault
  // credential must be too. Run this BEFORE `toolgenRegistry` below is populated by anything, so
  // it only ever cleans up what a PREVIOUS process left behind -- a crash between approval and
  // registration, a kill signal that skipped the shutdown drain in `gateway-main.ts` entirely, or
  // (belt-and-suspenders) a `toolgen.revoke`/shutdown sweep that itself failed partway. Nothing in
  // this process could have written a `toolgen.`-prefixed credential yet at this point, so there
  // is no live credential this can race.
  //
  // `...OrWarn`, not the bare sweep: `createPlatformServices()` is awaited unguarded at
  // `gateway-main.ts`'s call site, so an unguarded Vault I/O failure here (a locked/temporarily
  // inaccessible OS keychain) would abort the ENTIRE gateway boot over a bookkeeping pass --
  // matching `appendBootMarkerOrWarn`/`reconcileOrphanedCuSessionsOrWarn`.
  await sweepToolgenCredentialsOrWarn(vault, syncLogger);

  // Boot reconciliation for SAVED (persisted) generated tools (spec § 7.1, Task 8): re-verify every
  // `generated_tool` row against the Vault's current signing pubkey, repairing/re-enabling what
  // still verifies and disabling what does not, then sweep any `saved/<toolId>` directory with no
  // row. Run AFTER the credential sweep above (so a stale credential is gone before anything reads
  // saved-tool state) and BEFORE `toolgenRegistry` below is populated by anything -- this pass never
  // spawns a child process and never registers a tool itself, it only updates the database and the
  // `saved/` directory a later load reads from.
  //
  // `...OrWarn`, matching `sweepToolgenCredentialsOrWarn` immediately above: a database or
  // filesystem failure here must not abort gateway boot over a health-check pass.
  //
  // Loaded HERE rather than at `toolgenRegistry` below, because both boot passes now read it: the
  // `[tool_generation] enabled` kill switch and the org-policy lock-off have to reach the DURABLE
  // half (reconcile + load), not only creation and saving, or turning the capability off leaves
  // every already-approved saved tool loading and model-visible in every future session.
  const toolGenerationCfg = loadNimbusToolGenerationFromConfigDir(paths.configDir);
  await reconcileSavedToolsOrWarn({
    db,
    configDir: paths.configDir,
    vault,
    logger: syncLogger,
    config: toolGenerationCfg,
    // An EAGER snapshot of `policyGate.enforced()`, deliberately NOT the lazy getter
    // `toolgenGateDeps`/`toolgenSaveDeps` use below: both boot passes run synchronously right here,
    // so "at the moment of the pass" and "at the moment of construction" are the same instant, and
    // a getter would imply a re-read that never happens. `isToolgenCapabilityEnabled` fails CLOSED if
    // this is ever `undefined`, so a policy layer that could not resolve disables the durable half
    // rather than defaulting it on.
    enforced: policyGate.enforced(),
  });

  // `toolgenRegistry` is the ONE registry instance shared by three places: the gate (counts a
  // session's budget and registers a live tool), the broker's `approvedHostsFor` AND
  // `credentialHostsFor` (both read back the same artifact the owner approved -- fail-closed
  // `?? []` for an unknown/revoked toolId), and `PlatformServices.toolgenRegistry`, which
  // `gateway-main.ts`'s shutdown drains.
  const toolgenRegistry = new ToolgenRegistry();

  // Populate the registry's SAVED collection (Task 9, spec § 7.2) so a persisted tool is visible
  // to every session, not only demonstrable in a unit test that calls `registerSaved` by hand.
  // This RE-VERIFIES every row against the Vault's CURRENT pubkey rather than trusting
  // `reconcileSavedToolsOrWarn`'s cached `disabled_reason` column -- see
  // `loadSavedToolsIntoRegistry`'s docstring for why a health-report cache is never an authority a
  // loader may rely on. It is still not the security GATE: `spawnSavedTool` (invoked wherever a
  // saved tool is actually called) verifies a THIRD time before anything runs, and re-checks the
  // reconstructed manifest against the signed shape besides -- this load only decides what the
  // model and `nimbus tool list` are OFFERED.
  //
  // Wrapped, not `...OrWarn`-style delegated: a Vault or filesystem failure here must not abort
  // gateway boot over saved-tool visibility, matching the credential sweep and reconciliation pass immediately above.
  try {
    await loadSavedToolsIntoRegistry(
      {
        db,
        configDir: paths.configDir,
        vault,
        runtime: resolveRuntimeById("bun"),
        // The same kill switch the reconcile pass above reads, for the same reason: this load is
        // what makes a saved tool visible to `forSession` and therefore OFFERED to the model.
        config: toolGenerationCfg,
        enforced: policyGate.enforced(),
      },
      toolgenRegistry,
    );
  } catch (err) {
    syncLogger.warn(
      { err },
      "toolgen: could not load saved tools into the registry this boot; they remain saved but " +
        "are not visible until the next successful boot",
    );
  }

  const toolgenBroker = new ToolgenBroker({
    db,
    now: () => Date.now(),
    maxRequestsPerTool: toolGenerationCfg.maxRequestsPerTool,
    requestTimeoutMs: toolGenerationCfg.requestTimeoutMs,
    resolveHost: async (host) => (await lookup(host, { all: true })).map((r) => r.address),
    readCredential: (toolId, host) => readToolCredential(vault, toolId, host),
    // The artifact the owner approved IS the source of truth for this list -- an unknown or
    // revoked toolId gets NO approved hosts (the `?? []`), so every request from it is refused
    // and ledgered `blocked` rather than falling back to some other notion of "approved".
    // `findArtifact`, not `get`: a request may come from a SPAWNED SAVED tool (Task 12's
    // `spawnSavedTool`), which lives in the registry's saved collection, not its ephemeral one --
    // `get`'s `?? []` would refuse every host for such a tool regardless of what was approved.
    approvedHostsFor: (toolId) => toolgenRegistry.findArtifact(toolId)?.approvedHosts ?? [],
    // Mirrors `approvedHostsFor` immediately above: the SAME signed artifact (ephemeral or saved),
    // the same fail-closed `?? []` for an unknown/revoked toolId, so an unregistered tool is
    // refused for both reasons at once rather than being treated as "no credential was ever promised".
    credentialHostsFor: (toolId) => toolgenRegistry.findArtifact(toolId)?.credentialHosts ?? [],
    // A bare pass-through, deliberately -- `redirect: "error"` is set by `toolgen-broker.ts`
    // itself on the `init` it builds, not here, so the guarantee travels with the broker's checks
    // rather than living in this one wiring site (see `ToolgenBroker.handleFetch`'s docstring).
    doFetch: (url, init) => fetch(url, init),
  });
  const toolgenGateDeps: ToolgenGateDeps = {
    db,
    config: toolGenerationCfg,
    get enforced() {
      return policyGate.enforced();
    },
    registry: toolgenRegistry,
    // `subject` is resolved by the GATE (Task 9's normalised host list + credential-host subset)
    // and passed straight through -- it cannot be computed here: this closure is built ONCE at
    // boot, while approved hosts and their credential subset are per-request, and at draft time
    // nothing has been written to the Vault yet (`bindCredentials` runs AFTER drafting), so
    // probing the Vault from this closure would report nothing even if a boot-time closure could
    // see the request. `generate`/`hasDraftRoute`/`findEndpoints` are the only deps
    // `draftGeneratedTool` needs; all three are cheap, stateless wrappers over services already in
    // scope here.
    //
    // Built via `createDraftToolClosure` (`toolgen-draft.ts`), not an inline arrow, so the e2e test
    // (`test/integration/toolgen/toolgen-draft-e2e.test.ts`) drives this EXACT composition over its
    // own fake `generate`/`findEndpoints` rather than a test-authored copy of the shape -- reverting
    // this call, or how it is built, changes what that test exercises too.
    draftTool: createDraftToolClosure({
      generate: createToolgenDraftLlm(llmRegistry.llmRouter, toolGenerationCfg.drafting),
      // Shares ONE mode/locality decision with `generate` above (`resolveDraftProvider`), and is
      // what lets `draftGeneratedTool` refuse `drafting = "off"` BEFORE `findEndpoints` embeds the
      // description — which is an outbound request whenever `[embedding]` names a remote vendor.
      hasDraftRoute: createToolgenDraftRouteProbe(
        llmRegistry.llmRouter,
        toolGenerationCfg.drafting,
      ),
      findEndpoints: createEndpointFinder(localIndex),
    }),
    assertConfinement: (manifest) => {
      // The probe spawns through the runner directly (not sandbox-wrapper.ts), so its own per-policy
      // directory must exist before the spawn: canonical-path.ts falls back to the input spelling
      // for a missing path.
      const probeCwd = sandboxCwdFor(paths.sandboxDir, "toolgen-probe");
      mkdirSync(probeCwd, { recursive: true });
      return assertToolConfinement({ runner: sandboxRunner, manifest, cwd: probeCwd });
    },
    scriptDir: (toolId) => toolScriptDir(paths.configDir, toolId),
    writeScript: (toolId, source) => writeToolScript(paths.configDir, toolId, source),
    // cwd is the script's OWN directory: the manifest grants read only to `scriptDir(toolId)` plus
    // the runtime's own read paths, so spawning from anywhere else grants nothing extra and only
    // adds a directory the sandbox does not know about.
    // The exit callback is what makes `forSession`/`countForSession`'s "live tools only" claim
    // real: without it, nothing ever observes a generated tool's child dying, so a crashed tool
    // stays listed, stays model-visible and permanently burns a `maxToolsPerSession` slot.
    spawn: (envelope) =>
      spawnGeneratedTool(envelope, toolgenBroker, dirname(envelope.scriptPath), () =>
        toolgenRegistry.markTerminated(envelope.artifact.toolId),
      ),
    requestApproval: (input, ttlMs) => toolgenConsent.requestVerdict(input, ttlMs),
    // The sequential per-host write loop and the every-host-attempted revoke live in
    // `toolgen-credential-wiring.ts`, beside the guarantees their docstrings state.
    bindCredentials: createBindToolCredentials(vault),
    revokeCredentials: createRevokeToolCredentials(vault),
    now: () => Date.now(),
    newId: () => randomUUID(),
  };
  // Task 10's persistence surface. Shares `db` and `toolgenRegistry` with `toolgenGateDeps` above
  // (a saved tool a session just created must be visible to a same-process `toolgen.save` call
  // without a second lookup path) but owns its OWN approval broker (`toolgenSaveConsent`, never
  // `toolgenConsent`) -- see `ToolgenRpcCtx.saveConsent`'s docstring for why reusing the create
  // broker here would silently defeat the standing-approval distinction I40 exists to draw.
  const toolgenSaveDeps: ToolgenSaveDeps = {
    db,
    configDir: paths.configDir,
    config: toolGenerationCfg,
    get enforced() {
      return policyGate.enforced();
    },
    registry: toolgenRegistry,
    vault,
    requestApproval: (input, ttlMs) => toolgenSaveConsent.requestVerdict(input, ttlMs),
    now: () => Date.now(),
  };

  // Task 4's `toolgen.invoke` deps: everything `invokeSavedTool` (`toolgen-invoke-gate.ts`,
  // Tasks 1-3) needs to spawn, call and audit a SAVED tool. The owner's `nimbus tool run` uses them
  // as they are; the model's door (`toolgenModelDoor` below, I60) uses them with a pinned spawn,
  // only after a person approved the call.
  //
  // Resolved once, matching `loadSavedToolsIntoRegistry`'s own read of the same runtime above.
  const runtimeReadPaths = resolveRuntimeById("bun").requiredReadPaths();
  // One spawn path for both callers: `nimbus tool run` (no pin) and the model's door (pinned to the
  // artifact digest the owner approved, I60), so the two can never diverge in what they verify.
  const spawnSaved = async (toolId: string, pin?: ToolgenModelPin) => {
    const pubkeyB64 = await vault.get(TOOLGEN_SIGNING_PUBKEY);
    if (pubkeyB64 === null) {
      throw new ToolgenError(ERR_TOOLGEN_PUBKEY_UNAVAILABLE, "toolgen signing pubkey unavailable");
    }
    const row = getSavedTool(db, toolId);
    if (row === null) {
      throw new ToolgenError(ERR_TOOLGEN_NOT_SAVED, `tool "${toolId}" is not saved`);
    }
    return spawnSavedTool(toolId, {
      configDir: paths.configDir,
      pubkeyB64,
      sessionId: CLI_TOOLGEN_SESSION_ID,
      row: { approvedAt: row.approvedAt },
      runtime: { requiredReadPaths: () => runtimeReadPaths },
      readVerifiedSavedTool:
        pin === undefined
          ? readVerifiedSavedTool
          : pinReadVerified(readVerifiedSavedTool, pin.expectedDigest),
      savedToolDir,
      rewriteSavedToolScript,
      spawn: (envelope) => {
        // A model call re-checks its offer at the last moment before the child starts (I60), after
        // every wait above: a lock-off or an opt-out set meanwhile refuses the spawn.
        if (pin !== undefined && !pin.stillAllowed()) {
          throw new ToolgenError(
            ERR_TOOLGEN_MODEL_ACCESS_WITHDRAWN,
            `model access to "${toolId}" was withdrawn before it started`,
          );
        }
        return spawnGeneratedTool(envelope, toolgenBroker, dirname(envelope.scriptPath));
      },
    });
  };

  const toolgenInvokeDeps: ToolgenInvokeDeps = {
    config: toolGenerationCfg,
    // A GETTER, not a snapshot: org policy is re-resolved per call, so a policy tightened after
    // boot takes effect on the next invocation rather than at the next restart -- the same shape
    // as `toolgenGateDeps`/`toolgenSaveDeps` above.
    get enforced() {
      return policyGate.enforced();
    },
    registry: toolgenRegistry,
    spawn: (toolId) => spawnSaved(toolId),
    audit: (entry) => appendAuditEntry(db, entry),
    // Refusal-path disambiguation only -- see `ToolgenInvokeDeps.disabledReasonFor`. The row is a
    // health-report CACHE (I40), never an authority: it is read here to explain a refusal the
    // registry already decided, and can never make a tool invocable.
    disabledReasonFor: (toolId) => getSavedTool(db, toolId)?.disabledReason ?? null,
    // Asked before spawning, over the exact policy `spawnSavedTool` builds, so an unconfinable
    // sandbox is recorded as a refusal rather than as a run that failed. See the dep's docstring.
    confinementUnavailable: (toolId) =>
      sandboxRunner.canConfine(
        savedToolSpawnPolicy(toolId, savedToolDir(paths.configDir, toolId), runtimeReadPaths),
      ),
    now: () => Date.now(),
  };

  // The model's door to the owner's saved generated tools (S4, I60): every switch, the opt-in list
  // and the policy read live per listing and per call; `invoke` is reached only after a person's
  // approval of the call (`toolgen/toolgen-model-door.ts`), and its spawn is pinned to the artifact
  // digest that approval showed.
  const toolgenModelDoor: ToolgenModelDoorSource = {
    config: () => loadNimbusToolGenerationFromConfigDir(paths.configDir),
    enforced: () => policyGate.enforced(),
    // A governed install whose policy did not verify offers nothing: its `enforced()` is only the baseline.
    policyUnverified: () => policyGate.governanceIntended() && !policyGate.status().signatureValid,
    registry: toolgenRegistry,
    savedDigest: (toolId) => getSavedTool(db, toolId)?.artifactDigest ?? null,
    invoke: (toolId, input, pin) =>
      invokeSavedTool(
        { toolId, input, sessionId: CLI_TOOLGEN_SESSION_ID, approvalAuditId: pin.approvalAuditId },
        { ...toolgenInvokeDeps, spawn: (id) => spawnSaved(id, pin) },
      ),
    warn: (msg) => syncLogger.warn({ capability: "toolgen_model_access" }, msg),
  };

  ipcOpts.toolgenRpcCtx = {
    consent: toolgenConsent,
    gateDeps: toolgenGateDeps,
    saveDeps: toolgenSaveDeps,
    saveConsent: toolgenSaveConsent,
    invokeDeps: toolgenInvokeDeps,
    removeScript: (toolId) => removeToolScript(paths.configDir, toolId),
    // The DURABLE half of `toolgen.revoke`: `saved/<toolId>` -- body, artifact and signature. The
    // matching `generated_tool` row is dropped by the handler itself, which already holds `db`.
    // Without this pair, a revoked SAVED tool came straight back at the next boot and the standing
    // approval the save prompt promised was revocable had no withdrawal path at all.
    removeSavedDir: (toolId) => removeSavedTool(paths.configDir, toolId),
    // Deletes every `toolgen.<toolId>.*` Vault key by prefix -- excluding the signing keypair's own
    // `toolgen.signing.` prefix -- closing the leak where a revoked tool's per-host credential
    // outlived both the tool and the gateway.
    revokeCredentialsForTool: (toolId) => deleteCredentialsForTool(vault, toolId),
  };

  return {
    toolgenRegistry,
    toolgenModelDoor,
    bindIpc: (ipc) => {
      // I39 (S2 runtime tool generation): the tool-registration approval prompt reaches the local
      // owner via the same broadcast channel; they answer through toolgen.approvalRespond.
      // UNCONDITIONAL for the same reason as share/exec (`platform/assemble.ts`).
      toolgenConsent.setBroadcast((method, params) =>
        ipc.broadcast(method, asBroadcastParams(params)),
      );

      // I40 (S2 toolgen persistence): the SEPARATE tool-SAVE approval prompt reaches the local owner
      // via the same broadcast channel; they answer through toolgen.saveApprovalRespond. Without this
      // binding `toolgenSaveConsent.request(...)` broadcasts to nobody and every `toolgen.save` call
      // times out and is denied -- identical failure mode to a missing share, exec or toolgen binding,
      // on a SEPARATE broker instance from `toolgenConsent` immediately above.
      toolgenSaveConsent.setBroadcast((method, params) =>
        ipc.broadcast(method, asBroadcastParams(params)),
      );
    },
  };
}
