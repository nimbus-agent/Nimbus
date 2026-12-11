import net from "node:net";

import { socketFolderUnsafe } from "./socket-dir.ts";

/**
 * The one "is a gateway actually answering on this socket?" probe the CLI uses before it trusts
 * a `gateway.json` state file: `nimbus start` (reuse vs. start fresh) and `stopAndWaitForExit`
 * (signal vs. treat as stale) both ask it.
 *
 * The client is INJECTED rather than constructed here, because the two callers need two different
 * clients. `start.ts` passes an `IPCClient` from `../ipc-client/index.ts`, which the CLI command
 * tests replace via `mock.module` to script reachability. `stop-and-wait.ts` must probe the REAL
 * socket even inside that combined, mock-contaminated test run, and importing `IPCClient` straight
 * from `@nimbus-dev/client` does not escape the mock (Bun's `mock.module` follows the facade's
 * re-export and shadows the package too — observed: the combined run signalled a pid whose socket
 * had no listener). So it passes {@link rawSocketClient}, which shares nothing with that module.
 */

/** How long either caller waits for a state file's socket to accept a connection. */
export const SOCKET_PROBE_TIMEOUT_MS = 2000;

export interface ProbeClient {
  connect(): Promise<void>;
  disconnect(): Promise<void>;
}

/**
 * A bare `node:net` connection to `socketPath` — a Windows named pipe or a unix socket path, the
 * same two transports the gateway listens on (`@nimbus-dev/client` connects a Windows pipe exactly
 * this way). It speaks no protocol: connecting is the whole question, and it hangs up at once.
 *
 * IPC secrets S5: a socket in a `nimbus-<euid>` folder that is not private never counts as the
 * gateway — the probe is the only check that a recorded pid is still ours before a signal.
 */
export function rawSocketClient(
  socketPath: string,
  platform: NodeJS.Platform = process.platform,
  folderUnsafe: typeof socketFolderUnsafe = socketFolderUnsafe,
): ProbeClient {
  let sock: net.Socket | undefined;
  return {
    connect: () =>
      new Promise<void>((resolve, reject) => {
        if (folderUnsafe(socketPath, platform)) {
          reject(new Error("the socket's folder is not private"));
          return;
        }
        const s = net.createConnection(socketPath);
        sock = s;
        s.once("connect", () => {
          // Again once connected: a folder created between the check and the dial is foreign. This
          // runs in an event callback, so a throw (EACCES on an ancestor) must become a rejection.
          let unsafe: boolean;
          try {
            unsafe = folderUnsafe(socketPath, platform, "after");
          } catch (e) {
            s.destroy();
            reject(e);
            return;
          }
          if (unsafe) {
            s.destroy();
            reject(new Error("the socket's folder is not private"));
            return;
          }
          resolve();
        });
        s.once("error", reject);
      }),
    // `Promise.try`, not `async`: nothing here awaits, but a throwing `destroy()` must still reach
    // `probeSocketReachable`'s `.catch` as a rejection rather than escape its `finally`.
    disconnect: () =>
      Promise.try(() => {
        sock?.destroy();
      }),
  };
}

export async function probeSocketReachable(
  client: ProbeClient,
  timeoutMs: number,
): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        reject(new Error("probe timeout"));
      }, timeoutMs);
    });
    await Promise.race([client.connect(), timeout]);
    return true;
  } catch {
    return false;
  } finally {
    // The executor above runs synchronously, so `timer` is always assigned by now;
    // `clearTimeout` accepts `undefined` regardless.
    clearTimeout(timer);
    await client.disconnect().catch(() => {});
  }
}
