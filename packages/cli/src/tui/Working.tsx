import { Box, Text } from "ink";
import React from "react";

import type { Clock } from "./clock.ts";
import { WORKING_TICK_MS } from "./constants.ts";

const SIGNS = ["✻", "✽", "✶", "✢"] as const;

interface Props {
  readonly clock: Clock;
  /** When Enter was pressed. */
  readonly startedAt: number;
  readonly answering: boolean;
}

export function Working({ clock, startedAt, answering }: Props): React.JSX.Element {
  const [ticks, tick] = React.useReducer((n: number) => n + 1, 0);
  React.useEffect(() => {
    let off: () => void;
    const arm = (): void => {
      off = clock.after(WORKING_TICK_MS, () => {
        tick();
        arm();
      });
    };
    arm();
    return () => {
      off();
    };
  }, [clock]);
  const seconds = Math.max(0, Math.floor((clock.now() - startedAt) / 1000));
  return (
    <Box marginTop={1}>
      <Text wrap="truncate">
        {" "}
        {SIGNS[ticks % SIGNS.length]} {answering ? "Answering" : "Thinking"}…{" "}
        <Text dimColor>({seconds}s · Ctrl+C to stop)</Text>
      </Text>
    </Box>
  );
}
