import type { Instance } from "ink";
import { createCliFileLogger } from "../lib/cli-logger.ts";
import { gatewayNotRunningMessage } from "../lib/gateway-not-running.ts";
import { readGatewayState } from "../lib/gateway-process.ts";
import { ProvingIpcClient } from "../lib/ipc-proof/proving-ipc-client.ts";
import { requireProfilePaths } from "../paths.ts";
import { App } from "../tui/App.tsx";
import { currentFallbackEnv, detectFallbackReason } from "../tui/detect-fallback.ts";
import { IpcContext } from "../tui/ipc-context.ts";
import { renderTui } from "../tui/render-tui.ts";
import { runRepl } from "./repl.ts";

function printFallback(reason: string): void {
  process.stderr.write(`Unsuitable terminal detected (${reason}) — falling back to REPL.\n`);
}

/** Written directly on every way out: React's own cleanup is not certain to run there. */
function pasteModeOff(): void {
  if (process.stdout.isTTY) {
    process.stdout.write("\x1b[?2004l");
  }
}

export async function runTui(args: string[]): Promise<void> {
  if (args.includes("--help") || args.includes("-h")) {
    process.stdout.write(
      "nimbus tui — rich Ink TUI for interactive sessions.\n" +
        "Falls back to `nimbus repl` on unsuitable terminals (TERM=dumb, NO_COLOR, non-TTY, CI=true, height<20).\n" +
        "No flags.\n",
    );
    return;
  }

  const paths = requireProfilePaths();
  const state = await readGatewayState(paths);
  if (state === undefined) {
    process.stderr.write(`${gatewayNotRunningMessage(paths.demo === true)}\n`);
    process.exitCode = 1;
    return;
  }

  const reason = detectFallbackReason(currentFallbackEnv());
  if (reason !== null) {
    printFallback(reason);
    await runRepl(args);
    return;
  }

  const { logger } = await createCliFileLogger(paths);
  const client = new ProvingIpcClient(state.socketPath);
  await client.connect();

  const historyPath = `${paths.dataDir}/tui-query-history.json`;

  let ink: Instance | undefined;
  let closing: Promise<void> | undefined;
  const close = async (): Promise<void> => {
    // Gives the terminal back out of raw mode, also when a signal ends the app.
    ink?.unmount();
    pasteModeOff();
    try {
      await client.disconnect();
    } catch {
      // best-effort
    }
  };
  /** Closes once; every caller waits for that one close. */
  const cleanup = (): Promise<void> => {
    closing ??= close();
    return closing;
  };

  let exitCode: number | undefined;
  /** The first reason to exit decides the code; a later one only waits for the same close. */
  const exitWith = (code: number): void => {
    exitCode ??= code;
    // Unmounting lets `runTui` return, which must not end the process with another code first.
    process.exitCode = exitCode;
    void cleanup().then(() => {
      process.exit(exitCode);
    });
  };

  const handleSignal = (signal: NodeJS.Signals): void => {
    exitWith(signal === "SIGTERM" ? 143 : 130);
  };
  process.on("SIGINT", handleSignal);
  process.on("SIGTERM", handleSignal);
  process.on("exit", () => {
    pasteModeOff();
    void cleanup();
  });

  /** For `/clear`. What is above the screen stays: it may be the user's own shell history. */
  const clearScreen = (): void => {
    ink?.clear();
    process.stdout.write("\x1b[2J\x1b[H");
  };

  ink = renderTui(
    <IpcContext.Provider value={{ client, logger }}>
      <App
        historyPath={historyPath}
        clearScreen={clearScreen}
        onExit={() => {
          exitWith(0);
        }}
      />
    </IpcContext.Provider>,
  );
  await ink.waitUntilExit();
  await cleanup();
}
