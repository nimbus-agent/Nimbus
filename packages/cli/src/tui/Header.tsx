import { Text } from "ink";
import type React from "react";

import { stripTerminalText } from "../lib/strip-terminal-text.ts";
import { type ModelName, placeOf } from "./entries.ts";

interface Props {
  readonly version: string | undefined;
  readonly model: ModelName | undefined;
}

function modelText(model: ModelName): string {
  const place = placeOf(model);
  const where = place === undefined ? "" : ` (${place})`;
  return ` · ${stripTerminalText(model.name)}${where}`;
}

export function Header({ version, model }: Props): React.JSX.Element {
  return (
    <Text>
      {" "}
      <Text bold>✻ Nimbus</Text>
      {version === undefined ? "" : ` ${stripTerminalText(version)}`}
      {model === undefined ? "" : modelText(model)}
    </Text>
  );
}
