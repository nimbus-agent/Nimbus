import { afterEach, beforeEach, jest } from "bun:test";
import { EventEmitter } from "node:events";
import { stripVTControlCharacters } from "node:util";
import { render as inkRender } from "ink";
import { App } from "../App.tsx";
import type { Clock } from "../clock.ts";
import type { IpcContextValue } from "../ipc-context.ts";
import { IpcContext } from "../ipc-context.ts";
import type { StubIpcClient } from "../test-helpers/stub-client.ts";
import { makeHistoryPath } from "./context.ts";

export interface TerminalSize {
  readonly columns?: number | undefined;
  readonly rows?: number | undefined;
}

export const WIDE: TerminalSize = { columns: 120, rows: 40 };

/** A stdout whose size the test sets — including `undefined`, i.e. "the terminal did not say". */
export class SizedStdout extends EventEmitter {
  columns: number | undefined;
  rows: number | undefined;
  private readonly frames: string[] = [];

  constructor(size: TerminalSize) {
    super();
    this.columns = size.columns;
    this.rows = size.rows;
  }

  readonly write = (frame: string): boolean => {
    this.frames.push(frame);
    return true;
  };

  lastFrame(): string {
    return stripVTControlCharacters(this.frames.at(-1) ?? "");
  }
}

/** The stdin surface ink touches; the App's input handler only listens for `data`. */
export class KeyboardStdin extends EventEmitter {
  readonly isTTY = true;
  setEncoding(): this {
    return this;
  }
  setRawMode(): this {
    return this;
  }
  resume(): this {
    return this;
  }
  pause(): this {
    return this;
  }
  ref(): this {
    return this;
  }
  unref(): this {
    return this;
  }
  read(): null {
    return null;
  }
}

export interface LogRecord {
  readonly level: "debug" | "info" | "warn" | "error";
  readonly fields: Record<string, unknown>;
  readonly msg: string;
}

export function recordingLogger(into: LogRecord[]): IpcContextValue["logger"] {
  const at =
    (level: LogRecord["level"]) =>
    (fields: Record<string, unknown>, msg: string): void => {
      into.push({ level, fields, msg });
    };
  return {
    debug: at("debug"),
    info: at("info"),
    warn: at("warn"),
    error: at("error"),
  } as unknown as IpcContextValue["logger"];
}

export interface RenderedApp {
  readonly stdout: SizedStdout;
  readonly logs: LogRecord[];
  exits(): number;
  frame(): string;
  type(text: string): void;
  resize(size: TerminalSize): void;
  unmount(): void;
}

/**
 * Let pending promise continuations and React's passive effects run, without moving the clock.
 * React schedules effects with `setImmediate`, which bun's fake timers leave real, so this works
 * identically with real and fake timers. (Not `advanceTimersByTime(0)`: on bun 1.3.14 that fires
 * a timer still 1 ms in the future, which would blur every "not yet" assertion below.)
 */
export async function flush(): Promise<void> {
  for (let i = 0; i < 10; i++) {
    await new Promise<void>((resolve) => {
      setImmediate(resolve);
    });
  }
}

export const BASE_RESULTS: Readonly<Record<string, unknown>> = {
  "connector.listStatus": [],
  "watcher.list": [],
  "engine.askStream": { streamId: "s-test" },
  "consent.respond": { ok: true },
};

/**
 * Put an own property back exactly as it was. A runner whose stdout is piped (every CI run) has
 * NO own `isTTY`/`columns`/`rows`, so "as it was" means DELETED — restoring only when a descriptor
 * existed would leave the pin behind as a non-writable 120x40 for every later file in the process.
 */
export function restoreOwnProperty(
  target: object,
  key: string,
  original: PropertyDescriptor | undefined,
): void {
  if (original === undefined) {
    Reflect.deleteProperty(target, key);
  } else {
    Object.defineProperty(target, key, original);
  }
}

/** One test file's own state and hooks. Call it once, at the top of the file. */
export function setupAppLifecycleTests() {
  const cleanups: Array<() => void> = [];

  function renderApp(
    client: StubIpcClient,
    size: TerminalSize = WIDE,
    clock?: Clock,
    clearScreen?: () => void,
  ): RenderedApp {
    const history = makeHistoryPath("nimbus-tui-lifecycle-");
    const stdout = new SizedStdout(size);
    const stdin = new KeyboardStdin();
    const logs: LogRecord[] = [];
    let exitCount = 0;
    const context: IpcContextValue = { client: client.asClient(), logger: recordingLogger(logs) };
    const instance = inkRender(
      <IpcContext.Provider value={context}>
        <App
          historyPath={history.path}
          onExit={() => {
            exitCount += 1;
          }}
          {...(clock === undefined ? {} : { clock })}
          {...(clearScreen === undefined ? {} : { clearScreen })}
        />
      </IpcContext.Provider>,
      {
        stdout: stdout as unknown as NodeJS.WriteStream,
        stdin: stdin as unknown as NodeJS.ReadStream,
        stderr: new SizedStdout({}) as unknown as NodeJS.WriteStream,
        debug: true,
        exitOnCtrlC: false,
        patchConsole: false,
      },
    );
    let unmounted = false;
    const unmount = (): void => {
      if (!unmounted) {
        unmounted = true;
        instance.unmount();
      }
    };
    cleanups.push(() => {
      unmount();
      history.cleanup();
    });
    return {
      stdout,
      logs,
      exits: () => exitCount,
      frame: () => stdout.lastFrame(),
      type: (text) => {
        stdin.emit("data", text);
      },
      resize: (next) => {
        stdout.columns = next.columns;
        stdout.rows = next.rows;
        stdout.emit("resize");
      },
      unmount,
    };
  }

  let origIsTty: PropertyDescriptor | undefined;

  let origColumns: PropertyDescriptor | undefined;

  let origRows: PropertyDescriptor | undefined;

  beforeEach(() => {
    // Ink falls back to the process's own terminal size whenever the stdout above leaves a
    // dimension unset; pin it so that fallback never reaches the runner's real terminal.
    origIsTty = Object.getOwnPropertyDescriptor(process.stdout, "isTTY");
    origColumns = Object.getOwnPropertyDescriptor(process.stdout, "columns");
    origRows = Object.getOwnPropertyDescriptor(process.stdout, "rows");
    Object.defineProperty(process.stdout, "isTTY", { value: true, configurable: true });
    Object.defineProperty(process.stdout, "columns", { value: 120, configurable: true });
    Object.defineProperty(process.stdout, "rows", { value: 40, configurable: true });
  });

  afterEach(() => {
    try {
      // Unmount first, so effect cleanups clear their timers in the world that created them.
      for (const cleanup of cleanups.splice(0)) {
        cleanup();
      }
    } finally {
      // Never leak fake timers, or the pinned terminal size, into the next file of a combined run,
      // even if a cleanup threw.
      if (jest.isFakeTimers()) {
        jest.useRealTimers();
      }
      restoreOwnProperty(process.stdout, "isTTY", origIsTty);
      restoreOwnProperty(process.stdout, "columns", origColumns);
      restoreOwnProperty(process.stdout, "rows", origRows);
    }
  });

  return { renderApp };
}
