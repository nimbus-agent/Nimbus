/** Draws the input box. The keys are read in `use-keyboard.ts`. */
import { Box, Text } from "ink";
import type React from "react";

import type { MenuRow } from "./commands-menu.ts";
import { keyed } from "./keyed.ts";
import type { CursorRow } from "./screen-rows.ts";

interface Props {
  readonly rows: readonly CursorRow[];
  /** The commands the typed text can become, above the box. */
  readonly menu: readonly MenuRow[];
  readonly dim: boolean;
  /** Why Enter did nothing. */
  readonly notice: string | null;
  readonly cols: number;
}

/** Borders, padding and `> ` take this much of the width. */
export const INPUT_PADDING_COLS = 6;

export function QueryInput({ rows, menu, dim, notice, cols }: Props): React.JSX.Element {
  return (
    <Box flexDirection="column" marginTop={1}>
      {keyed(menu).map(({ key, value }) => (
        <Text key={key} dimColor={!value.selected} wrap="truncate">
          {" "}
          {value.text}
        </Text>
      ))}
      <Box
        flexDirection="column"
        borderStyle="round"
        borderDimColor={dim}
        width={cols}
        paddingX={1}
      >
        {keyed(rows).map(({ key, value: row }) => (
          <Text key={key} wrap="truncate">
            {key === "0" ? "> " : "  "}
            {row.before}
            <Text inverse>{row.at}</Text>
            {row.after}
          </Text>
        ))}
      </Box>
      {notice === null ? null : (
        <Text color="yellow" wrap="truncate">
          {"  "}
          {notice}
        </Text>
      )}
    </Box>
  );
}
