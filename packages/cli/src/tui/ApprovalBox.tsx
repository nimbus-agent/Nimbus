/** The label, the count and the two choices; the whole prompt is in the conversation above. */
import { Box, Text } from "ink";
import type React from "react";

import { stripTerminalText } from "../lib/strip-terminal-text.ts";
import { fitRow } from "./screen-rows.ts";
import type { HitlChoice } from "./state.ts";

const MAX_WIDTH = 60;

interface Props {
  readonly label: string;
  readonly pending: number;
  readonly selected: HitlChoice;
  /** An approving key came too soon. */
  readonly tooSoon: boolean;
  readonly cols: number;
}

/** Ink cannot put a title in a border, so the top line is written here. */
function topLine(label: string, pending: number, width: number): string {
  const count = `1 of ${String(pending)}`;
  const name = fitRow(stripTerminalText(label), Math.max(4, width - count.length - 9));
  const fill = Math.max(1, width - Bun.stringWidth(name) - count.length - 8);
  return `╭─ ${name} ${"─".repeat(fill)} ${count} ─╮`;
}

export function ApprovalBox(props: Props): React.JSX.Element {
  const width = Math.min(props.cols, MAX_WIDTH);
  const approve = props.selected === "approve";
  return (
    <Box flexDirection="column" marginTop={1}>
      <Text wrap="truncate">{topLine(props.label, props.pending, width)}</Text>
      <Box flexDirection="column" borderStyle="round" borderTop={false} width={width} paddingX={1}>
        <Text bold={approve} wrap="truncate">
          {approve ? "❯" : " "} Approve (a)
        </Text>
        <Text bold={!approve} wrap="truncate">
          {approve ? " " : "❯"} {"Reject  (r)"}
        </Text>
      </Box>
      {props.tooSoon ? (
        <Text color="yellow" wrap="truncate">
          {"  "}Read the action first
        </Text>
      ) : (
        <Text dimColor wrap="truncate">
          {"  "}Up/Down and Enter · Esc rejects · Ctrl+C stops everything
        </Text>
      )}
    </Box>
  );
}
