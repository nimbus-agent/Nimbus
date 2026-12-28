import { Box, Text } from "ink";
import React from "react";

import { ApprovalBox } from "./ApprovalBox.tsx";
import { Conversation, LiveAnswer } from "./Conversation.tsx";
import { type Clock, systemClock } from "./clock.ts";
import { MIN_HEIGHT_THRESHOLD, STATUS_POLL_INTERVAL_MS } from "./constants.ts";
import { useIpc } from "./ipc-context.ts";
import { QueryInput } from "./QueryInput.tsx";
import { StatusLine } from "./StatusLine.tsx";
import { statusText } from "./status-data.ts";
import { createTuiStore } from "./tui-store.ts";
import { useConsent } from "./use-consent.ts";
import { useGatewayEvents } from "./use-gateway-events.ts";
import { useHeader } from "./use-header.ts";
import { useKeyboard } from "./use-keyboard.ts";
import { useDisconnectOnClose, useReconnect } from "./use-reconnect.ts";
import { useRunControl } from "./use-run-control.ts";
import { useTerminalSize } from "./use-terminal-size.ts";
import { useIpcPoll } from "./useIpcPoll.ts";
import { liveView, statusLeft } from "./view.ts";
import { Working } from "./Working.tsx";

interface Props {
  readonly historyPath: string;
  readonly onExit: () => void;
  /** For the timed rules; tests move it by hand. */
  readonly clock?: Clock;
  /** Erases the screen for `/clear`; what scrolled above it stays. */
  readonly clearScreen?: () => void;
}

const keepScreen = (): void => undefined;

export function App(props: Props): React.JSX.Element {
  const { historyPath, onExit, clock = systemClock, clearScreen = keepScreen } = props;
  const { client, logger } = useIpc();
  const [store] = React.useState(() => createTuiStore());
  const state = React.useSyncExternalStore(store.subscribe, store.getState);

  useGatewayEvents(client, store, clock);
  const answerConsent = useConsent({ client, logger, store, clock });
  useHeader(client, store, clock);
  const disconnected = state.mode === "disconnected";
  const connectors = useIpcPoll<unknown>(
    "connector.listStatus",
    STATUS_POLL_INTERVAL_MS,
    disconnected,
  );
  const watchers = useIpcPoll<unknown>("watcher.list", STATUS_POLL_INTERVAL_MS, disconnected);

  const control = useRunControl({
    store,
    client,
    logger,
    clock,
    onExit,
    answerConsent,
    clearScreen,
    status: { connectors, watchers },
  });
  const keys = useKeyboard({ store, clock, historyPath, control });

  React.useEffect(() => {
    if (process.env["NIMBUS_BENCH"] === "1") {
      process.stderr.write("[tui] first-frame\n");
    }
  }, []);

  const { cols, rows } = useTerminalSize();
  const leaveRef = React.useRef(control.leave);
  leaveRef.current = control.leave;

  React.useEffect(() => {
    // A terminal that did not say its height reports 0.
    if (rows > 0 && rows < MIN_HEIGHT_THRESHOLD) {
      logger.info({ event: "tui.short-terminal-exit", rows }, "exiting for short terminal");
      leaveRef.current();
    }
  }, [rows, logger]);

  useDisconnectOnClose(client, store.dispatch);
  useReconnect(client, state.mode, store.dispatch);

  const request = state.hitlQueue[0];
  const view = liveView(state, keys, cols, rows > 0 ? rows : MIN_HEIGHT_THRESHOLD);

  return (
    <Box flexDirection="column">
      <Conversation entries={state.entries} cols={cols} generation={state.clears} />
      <LiveAnswer rows={view.live} first={!state.answerStarted} />
      {view.working ? (
        <Working
          clock={clock}
          startedAt={state.runStartedAt}
          answering={state.answerStarted || state.liveBuffer !== ""}
        />
      ) : null}
      {disconnected ? (
        <Text color="yellow" wrap="truncate">
          ⚠ Gateway disconnected — reconnecting… (press Ctrl+C to exit)
        </Text>
      ) : null}
      {request === undefined ? (
        <QueryInput
          rows={view.lines}
          menu={view.menu}
          dim={disconnected}
          notice={view.notice}
          cols={cols}
        />
      ) : (
        <ApprovalBox
          label={request.label}
          pending={state.hitlQueue.length}
          selected={state.hitlSelected}
          tooSoon={keys.tooSoon === request.requestId}
          cols={cols}
        />
      )}
      <StatusLine
        left={statusLeft(state, control.hint)}
        alert={control.hint !== "none" && !disconnected}
        right={statusText(connectors, watchers, clock.now())}
        cols={cols}
      />
    </Box>
  );
}
