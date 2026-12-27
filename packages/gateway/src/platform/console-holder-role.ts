/**
 * The `__nimbus-console-holder` role: a process that exists only to own a console with no window
 * for the moment the gateway needs to attach to it (`win32-console.ts`).
 *
 * It says `ready` once it runs, which means its console exists, and leaves when its stdin closes.
 * The gateway closes that stdin right after attaching, and the same close happens by itself if the
 * gateway dies first. `maxLifeMs` is the bound for a parent that does neither.
 */

export const CONSOLE_HOLDER_READY = "ready\n";

/** Longer than the gateway waits for `ready`, so the gateway always gives up first. */
export const CONSOLE_HOLDER_MAX_LIFE_MS = 60_000;

export interface ConsoleHolderIo {
  readonly stdin: Pick<NodeJS.ReadStream, "once" | "resume">;
  readonly write: (text: string) => void;
  readonly maxLifeMs: number;
}

const PROCESS_IO: ConsoleHolderIo = {
  stdin: process.stdin,
  write: (text) => {
    process.stdout.write(text);
  },
  maxLifeMs: CONSOLE_HOLDER_MAX_LIFE_MS,
};

/** Resolves when the parent closed stdin, when stdin failed, or after `maxLifeMs`. */
export function runConsoleHolderRole(io: ConsoleHolderIo = PROCESS_IO): Promise<void> {
  return new Promise<void>((resolve) => {
    const timer = setTimeout(done, io.maxLifeMs);
    function done(): void {
      clearTimeout(timer);
      resolve();
    }
    io.stdin.once("end", done);
    io.stdin.once("close", done);
    io.stdin.once("error", done);
    io.stdin.resume();
    io.write(CONSOLE_HOLDER_READY);
  });
}
