import type { EventEmitter } from "node:events";
import { chmodSync, existsSync, unlinkSync } from "node:fs";
import net from "node:net";

import { registerListener } from "../../locality/listener-registry.ts";
import { pipeOwnerRule } from "../../platform/owner-only-pipe.ts";
import {
  effectiveUid,
  ensurePrivateSocketDir,
  socketFolderToCheck,
} from "../../platform/socket-dir.ts";
import type { ClientSession, SessionWrite } from "../session.ts";
import type { BunSessionData } from "./options.ts";
import { createQueuedSocketWriter } from "./queued-socket-writer.ts";
import { createQuietStart, type PipeOwnerOptions } from "./quiet-start.ts";

const LIVE_PROBE_TIMEOUT_MS = 1_000;

/**
 * Whether anything accepts a connection on an existing socket path. Any connect error means no
 * listener (the error code differs by OS for a stale socket, a regular file or a directory), so
 * it counts as "dead"; only a probe that neither connects nor fails in time is "unknown".
 */
type SocketProbe = "live" | "dead" | "unknown";

function probeUnixSocket(listenPath: string): Promise<SocketProbe> {
  return new Promise((resolve) => {
    // Listeners first, then connect: Bun can report a failed connect during the call itself.
    // `resolve` and `destroy` are idempotent, so a second event after the first is harmless.
    const c = new net.Socket();
    const done = (r: SocketProbe): void => {
      clearTimeout(timer);
      c.destroy();
      resolve(r);
    };
    const timer = setTimeout(() => done("unknown"), LIVE_PROBE_TIMEOUT_MS);
    c.once("connect", () => done("live"));
    c.on("error", () => done("dead"));
    c.connect(listenPath);
  });
}

/**
 * Clears a stale socket file before binding — but only a stale one. A path another process is
 * listening on is refused with `EADDRINUSE`: unlinking it would hijack a live gateway's socket,
 * and this gateway would then commit its proof key over the live one's (IPC secrets S1).
 * Anything the probe cannot classify is left for the bind to report.
 */
export async function removeStaleUnixSocketIfPresent(
  listenPath: string,
  probe: (path: string) => Promise<"live" | "dead" | "unknown"> = probeUnixSocket,
): Promise<void> {
  if (!existsSync(listenPath)) {
    return;
  }
  const state = await probe(listenPath);
  if (state === "live") {
    throw Object.assign(new Error(`another process is listening on ${listenPath}`), {
      code: "EADDRINUSE",
    });
  }
  if (state === "unknown") {
    return;
  }
  try {
    unlinkSync(listenPath);
  } catch {
    /* stale or race — bind will surface EADDRINUSE */
  }
}

/**
 * IPC secrets S5: when `listenPath` sits in a private-socket folder (named `nimbus-<euid>`, whether
 * chosen by default, by `NIMBUS_GATEWAY_SOCKET` or as a demo endpoint), create that folder 0700 if
 * missing and refuse to listen unless it is private (`platform/socket-dir.ts`). Run before the
 * stale-socket cleanup, so nothing is unlinked inside a folder another user controls.
 */
export function ensureListenFolderPrivate(listenPath: string, os: NodeJS.Platform): void {
  const euid = effectiveUid();
  // The folder `listen` actually reaches (a link followed by `..` resolves the kernel's way).
  const dir = socketFolderToCheck(listenPath, os, euid);
  if (dir !== undefined) ensurePrivateSocketDir(dir, listenPath, euid);
}

export function chmodListenSocketBestEffort(listenPath: string): void {
  try {
    chmodSync(listenPath, 0o600);
  } catch {
    /* best-effort — platform-specific */
  }
}

export type AttachSessionFn = (write: SessionWrite) => ClientSession;

export type Win32ListenerHandle = {
  netServer: net.Server;
  winSockets: Set<net.Socket>;
  /** Call before a deliberate `close()` so the resulting 'close' is not reported as a fault. */
  markExpectedClose: () => void;
  /** Unregisters this pipe's `ListenerRegistry` probe. Call on every stop path. */
  unregisterListener: () => void;
};

function attachWin32Socket(
  attachSession: AttachSessionFn,
  winSockets: Set<net.Socket>,
  sock: net.Socket,
  first?: Buffer,
): void {
  winSockets.add(sock);
  const session = attachSession((line) => {
    sock.write(line);
  });
  const push = (buf: Buffer): void => {
    session.push(new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength));
  };
  sock.on("data", push);
  sock.on("end", () => {
    session.endInput();
  });
  sock.on("close", () => {
    winSockets.delete(sock);
    session.dispose();
  });
  sock.on("error", () => {
    winSockets.delete(sock);
    session.dispose();
  });
  // What a held connection sent before it had a session.
  if (first !== undefined) push(first);
}

/** A named-pipe server fault that happens AFTER the listen succeeded. */
export type Win32ServerFault = {
  readonly event: "error" | "close" | "rule_not_set";
  readonly error?: Error;
};

/** The sentence the gateway's log carries for a fault. */
export function win32FaultText(fault: Win32ServerFault): string {
  return fault.event === "rule_not_set"
    ? "the owner-only rule of the IPC named pipe is not set — a connection gets nothing until it sends, and the gateway tries again"
    : `IPC named-pipe server ${fault.event} after listen — clients will see ENOENT`;
}

export async function startWin32NetServer(
  listenPath: string,
  attachSession: AttachSessionFn,
  onFault?: (fault: Win32ServerFault) => void,
  ownerOnly?: PipeOwnerOptions,
): Promise<Win32ListenerHandle> {
  const winSockets = new Set<net.Socket>();
  const quietStart = createQuietStart(
    listenPath,
    ownerOnly ?? { rule: pipeOwnerRule() },
    winSockets,
    (sock, first) => attachWin32Socket(attachSession, winSockets, sock, first),
    (error) => onFault?.({ event: "rule_not_set", error }),
  );
  const netServer = await new Promise<net.Server>((resolve, reject) => {
    const server = net.createServer(quietStart.accept);
    const emitter = server as unknown as EventEmitter;
    // Scoped to the bind: this listener exists only to fail `start()`. Leaving it attached after
    // the promise settles made every LATER pipe error a call to an already-resolved `reject` —
    // a silent no-op that still counted as an 'error' handler, so the fault vanished entirely.
    const onStartupError = (err: Error): void => {
      reject(err);
    };
    emitter.once("error", onStartupError);
    server.listen(listenPath, () => {
      emitter.off("error", onStartupError);
      // Here and not after the promise: nothing may run between the listen and the rule.
      quietStart.listening();
      resolve(server);
    });
  });

  // A live pipe server is what the gateway's whole IPC surface rests on; if it errors or closes
  // out from under us, clients see ENOENT with nothing in the log to say why.
  let expectedClose = false;
  const emitter = netServer as unknown as EventEmitter;
  emitter.on("error", (err: Error) => {
    onFault?.({ event: "error", error: err });
  });
  emitter.on("close", () => {
    quietStart.stop();
    // `stop()` closes the server on purpose; only an unrequested close is a fault.
    if (!expectedClose) {
      onFault?.({ event: "close" });
    }
  });
  // `netServer.listening` is read LIVE on every probe call, not captured once — a post-listen
  // fault (an unrequested 'close'/'error', logged above as `pipe_server_close`/`pipe_server_error`)
  // leaves this server closed without anything calling `unregisterListener`, and a constant probe
  // would keep reporting a closed pipe as open until the next deliberate `stop()`.
  const unregisterListener = registerListener(() =>
    netServer.listening ? { name: "ipc", address: listenPath, loopback: true } : null,
  );
  return {
    netServer,
    winSockets,
    markExpectedClose: (): void => {
      expectedClose = true;
      quietStart.stop();
    },
    unregisterListener,
  };
}

export type BunUnixListenerHandle = {
  listener: ReturnType<typeof Bun.listen<BunSessionData>>;
  /** Unregisters this socket's `ListenerRegistry` probe. Call on every stop path. */
  unregisterListener: () => void;
};

export function startBunUnixListener(
  listenPath: string,
  attachSession: AttachSessionFn,
): BunUnixListenerHandle {
  const listener = Bun.listen<BunSessionData>({
    unix: listenPath,
    socket: {
      open(socket) {
        // Never `socket.write(line)` directly: Bun's raw write drops whatever the kernel did not
        // accept, which truncated large replies on macOS (8 KiB send buffer). See the writer.
        const writer = createQueuedSocketWriter(socket);
        const session = attachSession((line) => {
          writer.write(line);
        });
        socket.data = { session, writer };
      },
      drain(socket) {
        socket.data.writer.flush();
      },
      data(socket, data: Uint8Array) {
        socket.data.session.push(data);
      },
      close(socket) {
        const s = socket.data.session;
        s.endInput();
        s.dispose();
      },
      error(socket) {
        socket.data.session?.dispose();
      },
    },
  });
  const unregisterListener = registerListener(() => ({
    name: "ipc",
    address: listenPath,
    loopback: true,
  }));
  return { listener, unregisterListener };
}
