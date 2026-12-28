/** `nimbus tui`'s app in a real terminal, over a client that only writes down what it is asked. */
import { appendFileSync } from "node:fs";
import { App } from "../../../src/tui/App.tsx";
import { IpcContext, type IpcContextValue } from "../../../src/tui/ipc-context.ts";
import { renderTui } from "../../../src/tui/render-tui.ts";

const log = process.argv[2] ?? "";
const note = (line: string): void => appendFileSync(log, `${line}\n`);
const nothing = (): void => undefined;

let asked = 0;
const client = {
  call: async (method: string, params: unknown) => {
    note(`call ${method} ${JSON.stringify(params)}`);
    if (method !== "engine.askStream") {
      return { ok: true };
    }
    asked += 1;
    return { streamId: `s${String(asked)}` };
  },
  onNotification: nothing,
  offNotification: nothing,
  onClose: nothing,
  offClose: nothing,
  connect: () => Promise.resolve(),
  disconnect: () => Promise.resolve(),
};
const logger = { debug: nothing, info: nothing, warn: nothing, error: nothing };

process.on("SIGINT", () => {
  note("SIGINT");
  process.exit(130);
});
const ink = renderTui(
  <IpcContext.Provider value={{ client, logger } as unknown as IpcContextValue}>
    <App
      historyPath={`${log}.history.json`}
      clearScreen={() => {
        ink.clear();
        process.stdout.write("\x1b[2J\x1b[H");
      }}
      onExit={() => {
        note("exit");
        ink.unmount();
        process.exit(0);
      }}
    />
  </IpcContext.Provider>,
);
