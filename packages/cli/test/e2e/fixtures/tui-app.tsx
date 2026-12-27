/** `nimbus tui`'s app in a real terminal, over a client that only writes down what it is asked. */
import { appendFileSync } from "node:fs";
import { render } from "ink";
import { App } from "../../../src/tui/App.tsx";
import { IpcContext, type IpcContextValue } from "../../../src/tui/ipc-context.ts";
import { TUI_RENDER_OPTIONS } from "../../../src/tui/render-options.ts";

const log = process.argv[2] ?? "";
const note = (line: string): void => appendFileSync(log, `${line}\n`);
const nothing = (): void => undefined;

const client = {
  call: async (method: string, params: unknown) => {
    note(`call ${method} ${JSON.stringify(params)}`);
    return method === "engine.askStream" ? { streamId: "s1" } : { ok: true };
  },
  onNotification: nothing,
  offNotification: nothing,
  connect: () => Promise.resolve(),
  disconnect: () => Promise.resolve(),
};
const logger = { debug: nothing, info: nothing, warn: nothing, error: nothing };

process.on("SIGINT", () => {
  note("SIGINT");
  process.exit(130);
});
const ink = render(
  <IpcContext.Provider value={{ client, logger } as unknown as IpcContextValue}>
    <App
      historyPath={`${log}.history.json`}
      onExit={() => {
        note("exit");
        ink.unmount();
        process.exit(0);
      }}
    />
  </IpcContext.Provider>,
  TUI_RENDER_OPTIONS,
);
