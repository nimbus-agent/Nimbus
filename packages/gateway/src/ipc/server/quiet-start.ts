/**
 * The named pipe's owner-only rule can be set only after the listen, so a program of another account
 * that was waiting for the pipe can connect first, and keeps its right to read. Until the rule has
 * settled, a connection therefore becomes a session only when it sends its first bytes.
 */
import type net from "node:net";

const TICK_MS = 1_000;
/** A connection made before the rule is delivered before the second tick; the third is spare. */
const QUIET_TICKS = 3;
const SILENT_TICKS = 5;
const RETRY_TICKS = 5;

export type PipeOwnerOptions = {
  /** Restricts the listening pipe, and throws when it cannot. Without one there is no quiet time. */
  rule?: ((pipe: string) => void) | undefined;
  tickMs?: number;
  /** The interval, returned as its cancel function; a test drives the ticks itself. */
  every?: (tick: () => void, ms: number) => () => void;
};

function unrefInterval(tick: () => void, ms: number): () => void {
  const timer = setInterval(tick, ms);
  timer.unref();
  return () => clearInterval(timer);
}

export type QuietStart = {
  /** Takes every accepted connection. */
  accept: (sock: net.Socket) => void;
  /** Call once the pipe listens. */
  listening: () => void;
  /** Ends the interval and closes the connections still held. */
  stop: () => void;
};

export function createQuietStart(
  pipe: string,
  options: PipeOwnerOptions,
  winSockets: Set<net.Socket>,
  serve: (sock: net.Socket, first?: Buffer) => void,
  onNotSet: (error: Error) => void,
): QuietStart {
  const { rule, tickMs = TICK_MS, every = unrefInterval } = options;
  /** Held connections, each with the number of ticks it has been silent for. */
  const held = new Map<net.Socket, number>();
  let quiet = rule !== undefined;
  let inForce = false;
  let ticks = 0;
  let ticksInForce = 0;
  let cancel: (() => void) | undefined;

  const applyRule = (): void => {
    try {
      rule?.(pipe);
      inForce = true;
    } catch (e) {
      // One report: the later tries are every few seconds for as long as the gateway runs.
      if (ticks === 0) onNotSet(e instanceof Error ? e : new Error(String(e)));
    }
  };

  const stopTicking = (): void => {
    cancel?.();
    cancel = undefined;
  };

  const tick = (): void => {
    ticks += 1;
    for (const [sock, silent] of held) {
      if (silent + 1 < SILENT_TICKS) {
        held.set(sock, silent + 1);
      } else {
        held.delete(sock);
        sock.destroy();
      }
    }
    if (inForce) {
      ticksInForce += 1;
      if (ticksInForce >= QUIET_TICKS) quiet = false;
    } else if (ticks % RETRY_TICKS === 0) {
      applyRule();
    }
    if (!quiet && held.size === 0) stopTicking();
  };

  const hold = (sock: net.Socket): void => {
    held.set(sock, 0);
    winSockets.add(sock);
    const forget = (): void => {
      held.delete(sock);
      winSockets.delete(sock);
    };
    sock.on("error", forget);
    sock.on("close", forget);
    sock.once("data", (first: Buffer) => {
      if (held.delete(sock)) serve(sock, first);
    });
  };

  return {
    accept: (sock): void => {
      if (quiet) hold(sock);
      else serve(sock);
    },
    listening: (): void => {
      if (rule === undefined) return;
      applyRule();
      cancel = every(tick, tickMs);
    },
    stop: (): void => {
      stopTicking();
      for (const sock of held.keys()) sock.destroy();
      held.clear();
    },
  };
}
