import { randomUUID } from "node:crypto";
import { existsSync, unlinkSync } from "node:fs";
import type net from "node:net";
import { platform } from "node:os";
import { maskOutbound } from "../../guard/mask-boundaries.ts";
import { redactHoneytokensIn } from "../../honeytoken/match.ts";
import { caughtHoneytoken } from "../../honeytoken/report.ts";
import type { Updater } from "../../updater/updater.ts";
import { isOwnerReadKind, isOwnerWriteKind } from "../_lib/owner-kinds.ts";
import type { AgentInvokeHandler } from "../agent-invoke.ts";
import { ConsentCoordinatorImpl, type ConsentSessionWriter } from "../consent.ts";
import { createStreamRegistry } from "../engine-ask-stream.ts";
import { createCancelStreamHandler } from "../engine-cancel-stream.ts";
import {
  createGetSessionTranscriptHandler,
  requireTranscriptReader,
} from "../engine-get-session-transcript.ts";
import {
  errorResponse,
  isRequest,
  type JsonRpcId,
  type JsonRpcNotification,
  type JsonRpcOutbound,
  type JsonRpcRequest,
} from "../jsonrpc.ts";
import { channelUnproven } from "../proof/channel-unproven.ts";
import {
  createIpcProofServer,
  defaultProofKeyPublisher,
  stderrProofLog,
} from "../proof/ipc-proof-server.ts";
import { needsProvenConnection } from "../proof/secret-ipc-methods.ts";
import { ClientSession, type SessionWrite } from "../session.ts";
import type { GatewayStopHandler } from "../stop-rpc.ts";
import type { IPCServer } from "../types.ts";
import type { WorkflowRunHandler } from "../workflow-invoke.ts";
import { type ClientKind, ClientKindStore } from "./client-kind.ts";
import {
  automationRpcSkipped,
  connectorRpcSkipped,
  diagnosticsRpcSkipped,
  packRpcSkipped,
  peopleRpcSkipped,
  phase4RpcSkipped,
  registryRpcSkipped,
  type ServerCtx,
  sessionRpcSkipped,
  trustRpcSkipped,
} from "./context.ts";
import { demoRefusal } from "./demo-gate.ts";
import {
  cancelSecurityScansOf,
  tryDispatchAutomationRpc,
  tryDispatchConnectorRpc,
  tryDispatchDiagnosticsRpc,
  tryDispatchPackRpc,
  tryDispatchPeopleRpc,
  tryDispatchPhase4Rpc,
  tryDispatchRegistryRpc,
  tryDispatchSessionRpc,
  tryDispatchTrustRpc,
} from "./dispatchers.ts";
import {
  dispatchAgentInvoke,
  dispatchEngineAskStream,
  rpcConsentRespond,
  rpcGatewayPing,
  rpcIndexSearchRanked,
} from "./inline-handlers.ts";
import { createKindPolicy } from "./kind-policy.ts";
import type { BunSessionData, CreateIpcServerOptions } from "./options.ts";
import { RpcMethodError } from "./rpc-error.ts";
import { RunningRequests } from "./running-requests.ts";
import {
  chmodListenSocketBestEffort,
  ensureListenFolderPrivate,
  removeStaleUnixSocketIfPresent,
  startBunUnixListener,
  startWin32NetServer,
  win32FaultText,
} from "./socket-listeners.ts";
import { rpcVaultOrMethodNotFound } from "./vault-dispatch.ts";

async function rpcGetSessionTranscript(
  ctx: ServerCtx,
  clientId: string,
  params: unknown,
): Promise<unknown> {
  // I63: the kind first, before the index check, the params and any read.
  requireTranscriptReader(ctx.getClientKind(clientId));
  const li = ctx.options.localIndex;
  if (li === undefined) {
    throw new RpcMethodError(
      -32603,
      "engine.getSessionTranscript requires a configured local index",
    );
  }
  return await createGetSessionTranscriptHandler(li.rawDb)(params);
}

/**
 * `hostPlatform` chooses the transport, and exists as a test seam: the coverage run is Linux-only,
 * so the named-pipe arm below — the ONLY IPC transport on Windows — would otherwise never be
 * measured. `node:net` listens on a unix-socket path on POSIX exactly as it listens on a pipe name
 * on Windows, so forcing `"win32"` drives that arm end to end on every OS. Production omits it.
 */
export function createIpcServer(
  options: CreateIpcServerOptions,
  hostPlatform: () => NodeJS.Platform = platform,
): IPCServer {
  const startedAtMs = options.startedAtMs ?? Date.now();
  let agentInvokeHandler: AgentInvokeHandler | undefined = options.agentInvoke;
  let workflowRunHandler: WorkflowRunHandler | undefined = options.workflowRun;
  const sessions = new Map<string, ClientSession>();
  const clientKinds = options.clientKinds ?? new ClientKindStore();
  const proofLog = options.proofLog ?? stderrProofLog;
  const proof = createIpcProofServer(
    options.proofKey ??
      defaultProofKeyPublisher(options.runtimeDir ?? options.dataDir, options.listenPath, proofLog),
    proofLog,
  );
  const kindPolicy = createKindPolicy((clientId) => clientKinds.get(clientId));
  const writerOf = (clientId: string): ConsentSessionWriter | undefined =>
    sessions.has(clientId) ? (n) => sessions.get(clientId)?.writeNotification(n) : undefined;
  const consentImpl = new ConsentCoordinatorImpl(writerOf, undefined, kindPolicy.mayAnswer);

  const streamRegistry = createStreamRegistry();
  const runningRequests = new RunningRequests();

  let bunListener: ReturnType<typeof Bun.listen<BunSessionData>> | undefined;
  let netServer: net.Server | undefined;
  let winSockets: Set<net.Socket> = new Set();
  let markExpectedClose: (() => void) | undefined;
  // Set by whichever branch of start() actually binds — win32 pipe or unix socket — and cleared
  // (called) on every stop path below, so the `ipc` listener never outlives the socket it names.
  let unregisterIpcListener: (() => void) | undefined;

  function broadcastNotification(method: string, params: Record<string, unknown>): void {
    for (const session of sessions.values()) {
      session.writeNotification({ jsonrpc: "2.0", method, params });
    }
  }

  function notifyClient(
    clientId: string,
    method: string,
    params: Record<string, unknown>,
  ): boolean {
    const session = sessions.get(clientId);
    if (session === undefined) return false;
    session.writeNotification({ jsonrpc: "2.0", method, params });
    return true;
  }

  function notifyClientsOfKind(
    kind: ClientKind,
    method: string,
    params: Record<string, unknown>,
  ): number {
    let sent = 0;
    for (const [clientId, session] of sessions) {
      if (clientKinds.get(clientId) !== kind) continue;
      // One dying socket must not stop the send to the rest of that kind.
      try {
        session.writeNotification({ jsonrpc: "2.0", method, params });
        sent += 1;
      } catch {
        // that connection is going away; its close handler cleans up
      }
    }
    return sent;
  }

  if (options.voiceService !== undefined) {
    options.voiceService.onMicrophoneStateChange = (e) => {
      broadcastNotification("voice.microphoneActive", { active: e.active, source: e.source });
    };
  }

  const ctx: ServerCtx = {
    options,
    consentImpl,
    startedAtMs,
    streamRegistry,
    broadcastNotification,
    notifyClient,
    notifyClientsOfKind,
    countClientsOfKind: (kind) => clientKinds.count(kind),
    runningRequests,
    getAgentInvokeHandler: () => agentInvokeHandler,
    getWorkflowRunHandler: () => workflowRunHandler,
    getClientKind: (clientId: string) => clientKinds.get(clientId),
  };

  /**
   * I67: the kind is read when the frame is written, so a connection that has not declared an owner kind
   * (`unknown`) is masked, and one that declares `cli`/`ui`/`editor` is served as is from then on. With no
   * local index there are no fingerprints, and boot sets the guard context only from the index.
   */
  function outboundFor(clientId: string, msg: JsonRpcOutbound): JsonRpcOutbound {
    const kind = clientKinds.get(clientId);
    // I69: only the owner's own proven client may be shown a planted decoy (a local file they indexed).
    const isOwner = isOwnerWriteKind(kind) && proof.isProven(clientId);
    const shown = isOwner ? msg : redactHoneytokensIn(msg);
    if (isOwnerReadKind(kind)) return shown;
    const db = options.localIndex?.rawDb;
    return db === undefined ? shown : maskOutbound(db, shown);
  }

  function attachSession(write: SessionWrite): ClientSession {
    const clientId = randomUUID();
    const session = new ClientSession(
      clientId,
      write,
      handleRpc,
      (cid) => {
        sessions.delete(cid);
        clientKinds.forget(cid);
        proof.forget(cid);
        kindPolicy.forget(cid);
        consentImpl.onClientDisconnect(cid);
        cancelSecurityScansOf(cid);
        options.onClientDisconnected?.(cid);
      },
      // The method name is the gateway's own; the notification's content is never logged.
      (method, reason) => {
        const why = reason === "frame-limit" ? "over the frame limit" : "that could not be masked";
        process.stderr.write(`ipc: a ${method} notification ${why} was not sent\n`);
      },
    );
    // I67: every outbound frame of this session passes through `outboundFor`, from its first byte.
    session.setOutboundTransform((msg) => outboundFor(clientId, msg));
    sessions.set(clientId, session);
    options.onClientConnected?.(clientId);
    return session;
  }

  async function handleRpc(
    clientId: string,
    msg: JsonRpcRequest | JsonRpcNotification,
  ): Promise<void> {
    const session = sessions.get(clientId);
    if (session === undefined) {
      return;
    }

    if (!isRequest(msg)) {
      return;
    }

    const req = msg;
    const id: JsonRpcId = req.id;

    try {
      const result = await runningRequests.track(clientId, req.method, () =>
        dispatchMethod(clientId, session, req),
      );
      session.writeOutbound({ jsonrpc: "2.0", id, result });
    } catch (e) {
      if (e instanceof RpcMethodError) {
        session.writeOutbound(errorResponse(id, e.rpcCode, e.message, e.rpcData));
      } else {
        const message = e instanceof Error ? e.message : "Internal error";
        session.writeOutbound(errorResponse(id, -32603, message));
      }
    }
  }

  const laterRoutesSkipped = Symbol("laterRoutesSkipped");

  async function dispatchMethod(
    clientId: string,
    session: ClientSession,
    req: JsonRpcRequest,
  ): Promise<unknown> {
    const { method } = req;
    const params = req.params;

    // I69: refused with nothing said. The commit check looks at its own lines, so it can name them.
    if (method !== "guard.checkStaged" && caughtHoneytoken({ method, params }, "ipc", method)) {
      throw new RpcMethodError(-32603, "Internal error");
    }

    // I41 clause (6): a demo-rooted gateway refuses writes that would bring real credentials or
    // real data into a root labelled "not your data". The one routing choke point: the refused
    // methods are spread across four dispatchers.
    if (ctx.options.demo === true) {
      const refusal = demoRefusal(method);
      if (refusal !== undefined) throw refusal;
    }

    if (method === "session.declareKind") {
      const kind = clientKinds.declare(clientId, (params as { kind?: unknown } | undefined)?.kind);
      consentImpl.onKindDeclared(clientId);
      return { kind };
    }
    kindPolicy.requireMayCall(clientId, method);

    const proofOutcome = proof.tryHandle(clientId, method, params);
    if (proofOutcome !== undefined) return proofOutcome.value;

    // I62: a secret-carrying method runs only on a connection that completed the key-file proof.
    // Before any routing, so no dispatcher below can be reached unproven.
    if (needsProvenConnection(method) && !proof.isProven(clientId)) {
      throw channelUnproven();
    }

    return await routeAfterGates(clientId, session, req);
  }

  /** Routing proper: runs only after the I41/I62 gates in `dispatchMethod` have passed. */
  async function routeAfterGates(
    clientId: string,
    session: ClientSession,
    req: JsonRpcRequest,
  ): Promise<unknown> {
    const { method, params } = req;
    const sessionOutcome = await tryDispatchSessionRpc(ctx, method, params, clientId);
    if (sessionOutcome !== sessionRpcSkipped) return sessionOutcome;

    const automationOutcome = await tryDispatchAutomationRpc(
      ctx,
      clientId,
      session,
      method,
      params,
    );
    if (automationOutcome !== automationRpcSkipped) return automationOutcome;

    const registryOutcome = await tryDispatchRegistryRpc(ctx, clientId, method, params);
    if (registryOutcome !== registryRpcSkipped) return registryOutcome;

    const trustOutcome = await tryDispatchTrustRpc(ctx, method);
    if (trustOutcome !== trustRpcSkipped) return trustOutcome;

    const packOutcome = await tryDispatchPackRpc(ctx, clientId, method, params);
    if (packOutcome !== packRpcSkipped) return packOutcome;

    const laterOutcome = await routeLaterDispatchers(clientId, req);
    if (laterOutcome !== laterRoutesSkipped) return laterOutcome;
    return await dispatchCoreMethod(clientId, session, req);
  }

  /** Second half of the dispatcher chain; `laterRoutesSkipped` means none claimed the method. */
  async function routeLaterDispatchers(clientId: string, req: JsonRpcRequest): Promise<unknown> {
    const { method, params } = req;
    const connectorOutcome = await tryDispatchConnectorRpc(ctx, method, params, clientId);
    if (connectorOutcome !== connectorRpcSkipped) return connectorOutcome;

    const diagnosticsHit = await tryDispatchDiagnosticsRpc(ctx, method, params);
    if (diagnosticsHit !== diagnosticsRpcSkipped) return diagnosticsHit;

    const peopleOutcome = tryDispatchPeopleRpc(ctx, method, params);
    if (peopleOutcome !== peopleRpcSkipped) return peopleOutcome;

    const phase4Outcome = await tryDispatchPhase4Rpc(ctx, method, params, clientId);
    if (phase4Outcome !== phase4RpcSkipped) return phase4Outcome;
    return laterRoutesSkipped;
  }

  async function dispatchCoreMethod(
    clientId: string,
    session: ClientSession,
    req: JsonRpcRequest,
  ): Promise<unknown> {
    const { method, params } = req;
    switch (method) {
      case "gateway.ping":
        return rpcGatewayPing(ctx, params);
      case "index.searchRanked":
        return await rpcIndexSearchRanked(ctx, params);
      case "agent.invoke":
        return await dispatchAgentInvoke(ctx, session, clientId, params);
      case "consent.respond":
        return rpcConsentRespond(ctx, clientId, params);
      case "engine.askStream":
        return dispatchEngineAskStream(ctx, session, clientId, params);
      case "engine.cancelStream":
        return createCancelStreamHandler(ctx.streamRegistry)(params);
      case "engine.getSessionTranscript":
        return await rpcGetSessionTranscript(ctx, clientId, params);
      default:
        return await rpcVaultOrMethodNotFound(ctx, method, params, clientId);
    }
  }

  async function stopWin32Listener(s: net.Server): Promise<void> {
    netServer = undefined;
    markExpectedClose?.();
    markExpectedClose = undefined;
    unregisterIpcListener?.();
    unregisterIpcListener = undefined;
    for (const sock of winSockets) {
      sock.destroy();
    }
    winSockets.clear();
    await new Promise<void>((resolve) => {
      s.close(() => resolve());
    });
  }

  function stopBunListener(l: NonNullable<typeof bunListener>): void {
    bunListener = undefined;
    unregisterIpcListener?.();
    unregisterIpcListener = undefined;
    for (const sess of sessions.values()) {
      sess.dispose();
    }
    sessions.clear();
    l.stop(true);
    if (!existsSync(options.listenPath)) return;
    try {
      unlinkSync(options.listenPath);
    } catch {
      /* ignore */
    }
  }

  async function bindListener(): Promise<void> {
    if (hostPlatform() === "win32") {
      const handle = await startWin32NetServer(options.listenPath, attachSession, (fault) => {
        // stderr is redirected into the daily gateway log by `spawnGateway`, so this reaches the
        // same file the reader is already looking at. Pino's shape keeps existing greps working.
        process.stderr.write(
          `${JSON.stringify({
            level: 50,
            time: Date.now(),
            pid: process.pid,
            name: "ipc-pipe",
            event: `pipe_server_${fault.event}`,
            listenPath: options.listenPath,
            err: fault.error === undefined ? null : String(fault.error.stack ?? fault.error),
            msg: win32FaultText(fault),
          })}\n`,
        );
      });
      netServer = handle.netServer;
      winSockets = handle.winSockets;
      markExpectedClose = handle.markExpectedClose;
      unregisterIpcListener = handle.unregisterListener;
      return;
    }

    ensureListenFolderPrivate(options.listenPath, hostPlatform());
    await removeStaleUnixSocketIfPresent(options.listenPath);
    const handle = startBunUnixListener(options.listenPath, attachSession);
    bunListener = handle.listener;
    unregisterIpcListener = handle.unregisterListener;
    chmodListenSocketBestEffort(options.listenPath);
  }

  return {
    listenPath: options.listenPath,
    consent: consentImpl,
    setAgentInvokeHandler(handler: AgentInvokeHandler | undefined): void {
      agentInvokeHandler = handler;
    },
    setWorkflowRunHandler(handler: WorkflowRunHandler | undefined): void {
      workflowRunHandler = handler;
    },
    setUpdater(updater: Updater): void {
      options.updater = updater;
    },
    setUpdaterUnavailableReason(reason: string): void {
      options.updaterUnavailableReason = reason;
    },
    setStopHandler(handler: GatewayStopHandler): void {
      options.stopHandler = handler;
    },
    broadcast: broadcastNotification,
    notify: notifyClient,
    notifyKind: notifyClientsOfKind,
    async start(): Promise<void> {
      // The key is staged before the bind and moved into place right after it (design §5.1): a
      // client never reads an older key from this gateway, and a second gateway that loses the
      // bind never replaces or deletes the live gateway's key.
      proof.stage();
      try {
        await bindListener();
      } catch (e) {
        proof.abort();
        throw e;
      }
      proof.commit();
    },

    async stop(): Promise<void> {
      consentImpl.rejectAllPending("Gateway shutting down", "gateway shutting down");
      // Retire the key while this gateway still holds the socket: a replacement can bind only
      // after the release below, so the key it commits is never the one this stop deletes.
      proof.stop();
      if (netServer !== undefined) {
        await stopWin32Listener(netServer);
        return;
      }
      if (bunListener !== undefined) stopBunListener(bunListener);
    },
  };
}
