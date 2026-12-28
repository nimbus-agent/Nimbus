import { Box, Text } from "ink";
import type React from "react";

interface Props {
  readonly left: string;
  /** A hint that asks for something stands out. */
  readonly alert: boolean;
  readonly right: string;
  readonly cols: number;
}

/** One row. The right part is left out when both do not fit. */
export function StatusLine({ left, alert, right, cols }: Props): React.JSX.Element {
  const fits = Bun.stringWidth(left) + Bun.stringWidth(right) + 4 <= cols;
  return (
    <Box width={cols} paddingX={1} justifyContent="space-between">
      <Text dimColor={!alert} {...(alert ? { color: "yellow" } : {})} wrap="truncate">
        {left}
      </Text>
      {fits ? <Text dimColor>{right}</Text> : null}
    </Box>
  );
}
