/**
 * The wrapper's end of the Linux network forwarder, and the point where the policy is enforced.
 *
 * A forwarder inside the sandbox relays each connection over a unix socket to this code, outside
 * the sandbox. Everything on that socket is hostile: the only thing it may choose is WHICH entry to
 * check. The name, the port and the trust all come from the plan, and a connection goes only to an
 * address `allowedAddresses` kept for that entry.
 *
 * Wire format, one per unix connection: a 3-byte header, then the stream. Byte 0 is `T` or `D`,
 * bytes 1 and 2 the big-endian entry index (0 for `D`). `T` relays until either side closes. `D`
 * reads a 2-byte big-endian length and a datagram, writes a 2-byte length and the reply, and closes.
 *
 * Log lines hold a sanitised name, a port and a reason, never relayed bytes and never an address.
 */

import { mkdirSync, rmSync, statSync } from "node:fs";
import { dirname } from "node:path";
import { registerListener } from "../../locality/listener-registry.ts";
import { allowedAddresses } from "./net-address-rules.ts";
import {
  attemptClose,
  type Conn,
  hold,
  ignore,
  mergeHeld,
  replaceHeld,
} from "./net-forward-host/connection.ts";
import { type DnsHooks, startDns } from "./net-forward-host/dns-connection.ts";
import type { ForwardEntry } from "./net-forward-host/entry-plan.ts";
import { createNameTable, type NameTable } from "./net-forward-host/name-table.ts";
import { createRefusalLog, sanitiseName } from "./net-forward-host/refusal-log.ts";
import { startRelay } from "./net-forward-host/relay.ts";
import { HIGH_WATER_BYTES } from "./net-forward-host/relay-flow.ts";
import type { ByteSocket, ForwardHostOptions, NetSocketLike } from "./net-forward-host/types.ts";

export {
  type ForwardEntry,
  planForwardEntries,
  RESOLVER_ADDRESS,
} from "./net-forward-host/entry-plan.ts";
export { connectTcp, resolveOnHost } from "./net-forward-host/host-io.ts";
export { createRefusalLog, sanitiseName } from "./net-forward-host/refusal-log.ts";
export type {
  ForwardConnectionStats,
  ForwardHostOptions,
  NetSocketHandlers,
  NetSocketLike,
} from "./net-forward-host/types.ts";

const MAX_CONNECTIONS = 256;
const DEFAULT_HEADER_TIMEOUT_MS = 5000;
const HEADER_LENGTH = 3;
const KIND_TCP = 0x54; // "T"
const KIND_DNS = 0x44; // "D"

/** Exported for tests only, which drive a connection with no socket. Production uses `startForwardHost`. */
export class ForwardHost {
  private readonly conns = new Set<Conn>();
  private readonly names: NameTable;
  private readonly now: () => number;
  private readonly refusalLog: (name: string, port: number | null, reason: string) => void;
  private readonly headerTimeoutMs: number;
  private readonly dnsHooks: DnsHooks;

  constructor(private readonly opts: ForwardHostOptions) {
    this.names = createNameTable(opts.entries, opts.wildcards ?? []);
    this.now = opts.now ?? Date.now;
    this.refusalLog = createRefusalLog((line) => {
      try {
        opts.log(line);
      } catch {
        // A log sink never takes down the host.
      }
    }, this.now);
    this.headerTimeoutMs = opts.headerTimeoutMs ?? DEFAULT_HEADER_TIMEOUT_MS;
    this.dnsHooks = {
      names: this.names,
      close: (conn) => this.closeConn(conn),
      noteRefusedName: (rawName, port, reason) => this.noteRefusedName(rawName, port, reason),
    };
  }

  /** The new connection's record, or null when the cap is reached and it must be closed. */
  accept(side: ByteSocket): Conn | null {
    if (this.conns.size >= MAX_CONNECTIONS) return null;
    const conn: Conn = {
      side,
      startedAtMs: this.now(),
      timer: null,
      held: [],
      heldBytes: 0,
      dnsLength: null,
      onData: (chunk) => this.readHeader(conn, chunk),
      onDrain: ignore,
      onEnd: () => this.closeConn(conn),
      onClose: () => this.closeConn(conn),
      sawEof: false,
      dialing: false,
      closing: false,
      remote: null,
      reportClosed: null,
    };
    conn.timer = setTimeout(() => this.closeConn(conn), this.headerTimeoutMs);
    conn.timer.unref();
    this.conns.add(conn);
    return conn;
  }

  /** Runs one socket event, so a bug on a hostile path closes that connection and nothing else. */
  guarded(conn: Conn, event: () => void): void {
    if (conn.closing) return;
    try {
      event();
    } catch {
      this.closeConn(conn);
    }
  }

  closeConn(conn: Conn): void {
    if (conn.closing) {
      this.release(conn);
      return;
    }
    conn.closing = true;
    this.clearBound(conn);
    conn.held = [];
    attemptClose(conn.remote);
    attemptClose(conn.side);
    this.release(conn);
    conn.reportClosed?.();
  }

  private release(conn: Conn): void {
    if (conn.closing && !conn.dialing) this.conns.delete(conn);
  }

  private clearBound(conn: Conn): void {
    if (conn.timer !== null) clearTimeout(conn.timer);
    conn.timer = null;
  }

  closeAll(): void {
    for (const conn of this.conns) this.closeConn(conn);
  }

  private readHeader(conn: Conn, chunk: Uint8Array): void {
    const kind = conn.heldBytes === 0 ? chunk[0] : conn.held[0]?.[0];
    if (kind !== KIND_TCP && kind !== KIND_DNS) {
      this.closeConn(conn);
      return;
    }
    hold(conn, chunk);
    if (conn.heldBytes < HEADER_LENGTH) return;
    const bytes = mergeHeld(conn);
    const index = ((bytes[1] ?? 0) << 8) | (bytes[2] ?? 0);
    replaceHeld(conn, bytes.subarray(HEADER_LENGTH));
    if (kind === KIND_TCP) this.startTcp(conn, index);
    else startDns(this.dnsHooks, conn, index);
  }

  private noteRefusedName(rawName: string, port: number | null, reason: string): void {
    const name = sanitiseName(rawName);
    this.refusalLog(name, port, reason);
    try {
      this.opts.onRefusedName?.(name);
    } catch {
      // The seam never takes down the host.
    }
  }

  /** The name a connection on this entry resolves, from the plan and never from the forwarder. */
  private nameForEntry(index: number, entry: ForwardEntry): string | null {
    return entry.host ?? this.names.nameOnSlot(index);
  }

  private startTcp(conn: Conn, index: number): void {
    const entry = this.opts.entries[index];
    const name = entry === undefined ? null : this.nameForEntry(index, entry);
    if (entry === undefined || name === null) {
      this.closeConn(conn);
      return;
    }
    this.clearBound(conn);
    conn.side.pause();
    conn.onData = (chunk) => {
      hold(conn, chunk);
      if (conn.heldBytes > HIGH_WATER_BYTES) this.closeConn(conn);
    };
    conn.onEnd = () => {
      conn.sawEof = true;
    };
    conn.dialing = true;
    void this.dialAndRelay(conn, entry, name)
      .catch(() => this.closeConn(conn))
      .finally(() => {
        conn.dialing = false;
        if (conn.reportClosed === null) this.closeConn(conn);
        else this.release(conn);
      });
  }

  private async dialAndRelay(conn: Conn, entry: ForwardEntry, name: string): Promise<void> {
    const kept = await this.resolveAllowed(conn, entry, name);
    if (kept.length === 0 || conn.closing) return;
    const remote = await this.connectFirst(conn, kept, entry.port);
    if (remote === null) {
      if (!conn.closing) this.refusalLog(sanitiseName(name), entry.port, "connect failed");
      return;
    }
    if (conn.closing) {
      remote.close();
      return;
    }
    startRelay(
      {
        close: (c) => this.closeConn(c),
        guarded: (c, event) => this.guarded(c, event),
        report: (bytesToHost, bytesFromHost) =>
          this.reportClosed(conn, entry, name, bytesToHost, bytesFromHost),
      },
      conn,
      remote,
    );
  }

  /** Resolves once and filters once: only what this returns is ever connected to. */
  private async resolveAllowed(
    conn: Conn,
    entry: ForwardEntry,
    name: string,
  ): Promise<readonly string[]> {
    let answers: string[];
    try {
      answers = await this.opts.resolve(name);
    } catch {
      if (!conn.closing) this.refusalLog(sanitiseName(name), entry.port, "lookup failed");
      return [];
    }
    const kept = allowedAddresses({ host: name, trust: entry.trust }, answers);
    if (kept.length === 0 && !conn.closing) {
      this.noteRefusedName(name, entry.port, "refused address");
    }
    return kept;
  }

  private async connectFirst(
    conn: Conn,
    kept: readonly string[],
    port: number,
  ): Promise<NetSocketLike | null> {
    for (const ip of kept) {
      if (conn.closing) return null;
      try {
        // Deliberately sequential: kept addresses are tried in order, and the first success stops it.
        return await this.opts.connect(ip, port); // kept addresses are tried in order; the first success stops the loop
      } catch {
        // The next kept address, if any.
      }
    }
    return null;
  }

  private reportClosed(
    conn: Conn,
    entry: ForwardEntry,
    name: string,
    bytesToHost: number,
    bytesFromHost: number,
  ): void {
    try {
      this.opts.onConnectionClosed?.(
        { ...entry, host: name },
        {
          startedAtMs: conn.startedAtMs,
          durationMs: this.now() - conn.startedAtMs,
          bytesToHost,
          bytesFromHost,
        },
      );
    } catch {
      // The seam never takes down the host.
    }
  }
}

/** Only the wrapper and the outer `bwrap` may reach the socket, so its directory must be private. */
function ensurePrivateDirectory(dir: string): void {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (process.platform !== "win32" && (statSync(dir).mode & 0o077) !== 0) {
    throw new Error(`the forwarder socket's directory is not private: ${dir}`);
  }
}

/**
 * Starts the host. The bind is synchronous, so the socket exists before the helper spawns, and a
 * failure to bind throws here, which refuses the spawn.
 */
export function startForwardHost(opts: ForwardHostOptions): { close(): void } {
  ensurePrivateDirectory(dirname(opts.socketPath));
  const host = new ForwardHost(opts);
  const listener = Bun.listen<Conn | null>({
    unix: opts.socketPath,
    allowHalfOpen: true,
    data: null,
    socket: {
      open(socket) {
        const conn = host.accept({
          write: (data) => socket.write(data),
          // With no argument this is shutdown(SHUT_WR). `shutdown(true)` is SHUT_RD on Bun 1.4,
          // the reverse of its doc comment, and `end()` closes both ways.
          shutdownWrite: () => socket.shutdown(),
          close: () => socket.end(),
          pause: () => socket.pause(),
          resume: () => socket.resume(),
        });
        socket.data = conn;
        if (conn === null) socket.end();
      },
      data(socket, chunk) {
        const conn = socket.data;
        if (conn !== null) host.guarded(conn, () => conn.onData(chunk));
      },
      drain(socket) {
        const conn = socket.data;
        if (conn !== null) host.guarded(conn, () => conn.onDrain());
      },
      end(socket) {
        const conn = socket.data;
        if (conn !== null) host.guarded(conn, () => conn.onEnd());
      },
      close(socket) {
        const conn = socket.data;
        if (conn !== null) host.guarded(conn, () => conn.onClose());
      },
      error(socket) {
        if (socket.data !== null) host.closeConn(socket.data);
      },
    },
  });
  // Registered as D31 requires. The wrapper is its own process, so no locality panel reads this
  // copy of the registry.
  const unregisterListener = registerListener(() => ({
    name: "sandbox_forward",
    address: opts.socketPath,
    loopback: true,
  }));
  let closed = false;
  return {
    close(): void {
      if (closed) return;
      closed = true;
      unregisterListener();
      host.closeAll();
      listener.stop(true);
      rmSync(opts.socketPath, { force: true });
    },
  };
}
