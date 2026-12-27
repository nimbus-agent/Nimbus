/** The finished entries, printed once each, and the part of the answer that is still running. */
import { Box, Static, Text } from "ink";
import type React from "react";

import { displayText } from "../lib/display-text.ts";
import { stripTerminalText } from "../lib/strip-terminal-text.ts";
import type { TuiEntry } from "./entries.ts";
import { Header } from "./Header.tsx";
import { keyed } from "./keyed.ts";
import { type Line, renderMarkdown } from "./markdown.ts";

function MarkdownLine({ line }: { readonly line: Line }): React.JSX.Element {
  if (line.length === 0) {
    return <Text> </Text>;
  }
  return (
    <Text>
      {keyed(line).map(({ key, value: span }) => (
        <Text
          key={key}
          bold={span.bold === true}
          italic={span.italic === true}
          dimColor={span.dim === true}
          {...(span.code === true ? { color: "cyan" } : {})}
        >
          {span.text}
        </Text>
      ))}
    </Text>
  );
}

/** `●` stands before the first block of an answer only; what follows is indented under it. */
function Marked(props: {
  readonly first: boolean;
  readonly children: React.ReactNode;
}): React.JSX.Element {
  return (
    <Box marginTop={props.first ? 1 : 0}>
      <Box width={2} flexShrink={0}>
        <Text>{props.first ? "● " : "  "}</Text>
      </Box>
      <Box flexDirection="column" flexGrow={1}>
        {props.children}
      </Box>
    </Box>
  );
}

function answerView(entry: Extract<TuiEntry, { kind: "answer" }>): React.JSX.Element {
  return (
    <Marked first={entry.first}>
      {keyed(renderMarkdown(entry.text, entry.openFence)).map(({ key, value }) => (
        <MarkdownLine key={key} line={value} />
      ))}
    </Marked>
  );
}

function promptView(entry: Extract<TuiEntry, { kind: "prompt" }>): React.JSX.Element {
  return (
    <Box flexDirection="column" marginTop={1}>
      <Text color="yellow">● Approval needed: {stripTerminalText(entry.label)}</Text>
      <Box paddingLeft={2}>
        <Text>{displayText(entry.text)}</Text>
      </Box>
    </Box>
  );
}

/** One row for each line: a long name is cut, not wrapped. */
function listingView(lines: readonly string[]): React.JSX.Element {
  return (
    <Box flexDirection="column" marginTop={1} paddingLeft={2}>
      {keyed(lines).map(({ key, value }) => (
        <Text key={key} wrap="truncate">
          {value}
        </Text>
      ))}
    </Box>
  );
}

function entryView(entry: TuiEntry): React.JSX.Element {
  switch (entry.kind) {
    case "header":
      return <Header version={entry.version} model={entry.model} />;
    case "query":
      return (
        <Box marginTop={1}>
          <Text dimColor>{"> "}</Text>
          <Text>{displayText(entry.text)}</Text>
        </Box>
      );
    case "answer":
      return answerView(entry);
    case "meta":
      return <Text dimColor> {stripTerminalText(entry.text)}</Text>;
    case "error":
      return <Text color="red">❌ {displayText(entry.text)}</Text>;
    case "listing":
      return listingView(entry.lines);
    case "prompt":
      return promptView(entry);
    case "outcome":
      return <Text color="yellow">{stripTerminalText(entry.text)}</Text>;
  }
}

export function Conversation(props: {
  readonly entries: readonly TuiEntry[];
  readonly cols: number;
  /** A new number starts `<Static>` again, for the entries after `/clear`. */
  readonly generation: number;
}): React.JSX.Element {
  return (
    <Static key={props.generation} items={props.entries as TuiEntry[]}>
      {(entry, index) => (
        <Box key={index} flexDirection="column" width={props.cols}>
          {entryView(entry)}
        </Box>
      )}
    </Static>
  );
}

/** Plain rows, already cut to the width: Ink adds none of its own. */
export function LiveAnswer(props: {
  readonly rows: readonly string[];
  readonly first: boolean;
}): React.JSX.Element | null {
  if (props.rows.length === 0) {
    return null;
  }
  return (
    <Box flexDirection="column" marginTop={props.first ? 1 : 0}>
      {keyed(props.rows).map(({ key, value }) => (
        <Text key={key} wrap="truncate">
          {props.first && key === "0" ? "● " : "  "}
          {value}
        </Text>
      ))}
    </Box>
  );
}
