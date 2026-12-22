import { Box } from "ink";
import type React from "react";

import { ConnectorHealth } from "./ConnectorHealth.tsx";
import { NARROW_LAYOUT_COLUMN_THRESHOLD } from "./constants.ts";
import { ResultStream, type ResultStreamEntry } from "./ResultStream.tsx";
import { SubTaskPane } from "./SubTaskPane.tsx";
import type { TuiState } from "./state.ts";
import { WatcherPane } from "./WatcherPane.tsx";

interface Props {
  readonly cols: number;
  readonly mode: TuiState["mode"];
  readonly entries: ResultStreamEntry[];
  readonly liveBuffer: string;
  readonly hitlBanner: string | null;
  readonly clearKey: number;
}

/** The result stream and the status panes: side by side, or stacked in a narrow terminal. */
export function Panes(props: Props): React.JSX.Element {
  const { cols, mode, entries, liveBuffer, hitlBanner, clearKey } = props;
  const narrow = cols < NARROW_LAYOUT_COLUMN_THRESHOLD;
  return narrow ? (
    <Box flexDirection="column">
      <ResultStream entries={entries} liveBuffer={liveBuffer} hitlBanner={hitlBanner} />
      <Box>
        <ConnectorHealth mode={mode} />
        <WatcherPane mode={mode} />
        <SubTaskPane clearKey={clearKey} />
      </Box>
    </Box>
  ) : (
    <Box flexDirection="row">
      {/*
            BUG-004: cap the left pane width so the right pane sits adjacent
            instead of floating at the far edge on wide modern terminals
            (250-col Windows Terminal was the trigger). 32 = right-pane
            width 30 + 2 cols of slack.
          */}
      <Box flexDirection="column" width={Math.min(Math.max(cols - 32, 40), 120)}>
        <ResultStream entries={entries} liveBuffer={liveBuffer} hitlBanner={hitlBanner} />
      </Box>
      <Box flexDirection="column" width={30} borderStyle="single" borderColor="gray" paddingX={1}>
        <ConnectorHealth mode={mode} />
        <WatcherPane mode={mode} />
        <SubTaskPane clearKey={clearKey} />
      </Box>
    </Box>
  );
}
