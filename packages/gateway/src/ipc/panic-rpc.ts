import type { PairingWindowController } from "../clips/pairing-window.ts";
import { DelegationStore } from "../engine/delegation-store.ts";
import type { DiscoveryProvider } from "../federation/discovery.ts";
import { NamespaceStore } from "../federation/namespace-store.ts";
import type { LocalIndex } from "../index/local-index.ts";
import { buildPanicInventory, type PanicInventory } from "../panic/panic-inventory.ts";
import type { PanicLatch } from "../panic/panic-latch.ts";
import { type PanicResult, panicAuditFor, runPanic } from "../panic/panic-run.ts";
import { buildPanicSteps, type PanicService } from "../panic/panic-steps.ts";
import type { PolicyGate } from "../policy/policy-gate.ts";
import type { PolicyStore } from "../policy/policy-store.ts";
import { TeamVaultStore } from "../teamvault/team-vault-store.ts";
import type { NimbusVault } from "../vault/nimbus-vault.ts";
import type { RpcMissOrHit } from "./_lib/dispatch-by-method.ts";
import { isOwnerWriteKind } from "./_lib/owner-kinds.ts";
import type { ChatopsRpcCtx } from "./chatops-rpc.ts";
import type { LanServer } from "./lan-server.ts";
import type { ClientKind } from "./server/client-kind.ts";

/**
 * `panic.plan` / `panic.run` (Phase 12 Wave 5, `nimbus panic`). Both are owner WRITE kinds only
 * (`cli`, `ui`; I63 `OWNER_WRITE_BY_KIND`): `panic.plan` changes nothing but names every peer and
 * every credential the owner must rotate, so an `editor` connection is refused it too. Both are
 * refused over LAN (the `panic` namespace in `FORBIDDEN_OVER_LAN`), absent from the renderer
 * allowlist, HTTP and every model or agent door. Neither result ever carries a Vault value.
 */

export class PanicRpcError extends Error {
  constructor(
    readonly rpcCode: number,
    message: string,
  ) {
    super(message);
    this.name = "PanicRpcError";
  }
}

/** The owner's typed confirmation word, checked here too (defence in depth; the CLI asks for it). */
export const PANIC_CONFIRM_WORD = "panic";

export interface PanicRpcDeps {
  plan(): Promise<PanicInventory>;
  run(): Promise<PanicResult>;
}

/** One per gateway: a second `panic.run` while one is running is refused, never run twice. */
export interface PanicRunGuard {
  inFlight: boolean;
}

/** The gateway's running objects panic acts on: a structural subset of the IPC server options. */
export interface PanicSources {
  readonly vault: NimbusVault;
  readonly localIndex?: LocalIndex | undefined;
  readonly panicLatch?: PanicLatch | undefined;
  readonly panicPolicy?: { readonly store: PolicyStore; readonly gate: PolicyGate } | undefined;
  readonly lanServer?: Pick<LanServer, "listenAddr" | "stop"> | undefined;
  readonly federationDiscovery?: Pick<DiscoveryProvider, "stop"> | undefined;
  readonly chatopsRpcCtx?: Pick<ChatopsRpcCtx, "isRunning" | "stop"> | undefined;
  /** The web-clipper pairing window (I30), shut by the `http_bearers` step. */
  readonly clipPairingController?: Pick<PairingWindowController, "cancel"> | undefined;
}

/**
 * Wire the panic runner to the running gateway, read at call time (assembly assigns these options
 * in its own order). `undefined` when the gateway has no index, no panic latch or no policy store:
 * a run there could not close what it promises.
 */
export function panicRpcDepsFrom(src: PanicSources): PanicRpcDeps | undefined {
  const { vault, localIndex, panicLatch: latch, panicPolicy: policy } = src;
  if (localIndex === undefined || latch === undefined || policy === undefined) return undefined;
  const db = localIndex.getDatabase();
  const delegations = new DelegationStore(db);
  const grants = new NamespaceStore(db);
  const teamVaultGrants = new TeamVaultStore(db);
  const lanServer = src.lanServer;
  const chatops = src.chatopsRpcCtx;
  // LAN is running while it has a listen address; ChatOps while its service says so (Task 7).
  const lan: PanicService | undefined =
    lanServer === undefined
      ? undefined
      : { running: () => lanServer.listenAddr() !== undefined, stop: () => lanServer.stop() };
  const chatopsSvc: PanicService | undefined =
    chatops === undefined
      ? undefined
      : { running: () => chatops.isRunning(), stop: () => chatops.stop() };
  const inventory = () =>
    buildPanicInventory({
      vault,
      lanListening: () => lan?.running() ?? false,
      chatopsRunning: () => chatopsSvc?.running() ?? false,
      delegations,
      grants,
      teamVaultGrants,
      lanPeers: localIndex,
      policy: policy.store,
    });
  const now = () => Date.now();
  return {
    plan: inventory,
    run: async () => {
      const before = await inventory();
      const steps = buildPanicSteps({
        vault,
        latch,
        ...(lan === undefined ? {} : { lan }),
        ...(src.federationDiscovery === undefined ? {} : { discovery: src.federationDiscovery }),
        ...(chatopsSvc === undefined ? {} : { chatops: chatopsSvc }),
        ...(src.clipPairingController === undefined
          ? {}
          : { clipPairing: src.clipPairingController }),
        delegations,
        grants,
        teamVaultGrants,
        lanPeers: localIndex,
        policy,
        now,
      });
      return runPanic(steps, panicAuditFor(db), now, before);
    },
  };
}

function isEmptyParams(params: unknown): boolean {
  if (params === undefined || params === null) return true;
  return typeof params === "object" && !Array.isArray(params) && Object.keys(params).length === 0;
}

function assertConfirmed(params: unknown): void {
  const ok =
    typeof params === "object" &&
    params !== null &&
    !Array.isArray(params) &&
    Object.keys(params).length === 1 &&
    (params as { confirm?: unknown }).confirm === PANIC_CONFIRM_WORD;
  if (!ok) {
    throw new PanicRpcError(
      -32602,
      `ERR_PANIC_CONFIRM_REQUIRED: panic.run takes exactly { confirm: "${PANIC_CONFIRM_WORD}" }`,
    );
  }
}

/**
 * Route one `panic.*` call. Order: the method, the CONNECTION's kind (never a param), the gateway's
 * wiring, the params, then the single-flight guard. The guard is set before the first await, so two
 * calls in the same tick cannot both pass it.
 */
export async function dispatchPanicRpc(
  method: string,
  params: unknown,
  callerKind: ClientKind,
  depsFor: () => PanicRpcDeps | undefined,
  guard: PanicRunGuard,
): Promise<RpcMissOrHit<PanicInventory | PanicResult>> {
  if (method !== "panic.plan" && method !== "panic.run") return { kind: "miss" };
  if (!isOwnerWriteKind(callerKind)) {
    throw new PanicRpcError(
      -32000,
      `ERR_PANIC_FORBIDDEN_CLIENT: ${method} is served only to the owner's CLI and desktop, on a connection that declared its kind`,
    );
  }
  // Built only after the kind check: a refused caller makes the gateway construct nothing.
  const deps = depsFor();
  if (deps === undefined) {
    throw new PanicRpcError(
      -32000,
      "ERR_PANIC_UNAVAILABLE: this gateway has no local index, panic latch or policy store",
    );
  }
  if (method === "panic.plan") {
    if (!isEmptyParams(params)) {
      throw new PanicRpcError(-32602, "panic.plan takes no params");
    }
    return { kind: "hit", value: await deps.plan() };
  }
  assertConfirmed(params);
  if (guard.inFlight) {
    throw new PanicRpcError(-32000, "ERR_PANIC_RUNNING: a panic run is already in progress");
  }
  guard.inFlight = true;
  try {
    return { kind: "hit", value: await deps.run() };
  } finally {
    guard.inFlight = false;
  }
}
