// D42(a): which files may name each part of a bound or pinned write.
import { D42_EXECUTOR, D42_REGISTRY } from "./bound-write-pins.ts";

export const D42_STEP = "packages/gateway/src/engine/prepare-step.ts";
/** A ticket's revision from the prompt's read into the request, and the one function that writes such a field. */
const D42_PINNED = "packages/gateway/src/engine/pinned-state.ts";
const D42_FIELDS = "packages/gateway/src/engine/gateway-fields.ts";
export const D42_TOOLS = "packages/gateway/src/connectors/connector-writes/prepare-tools.ts";
/** `withBound`, the one row builder that reads the prepare-tool set. */
const D42_TYPES = "packages/gateway/src/connectors/connector-writes/types/bound-declaration.ts";
const D42_WRITE_REGISTRY = "packages/gateway/src/connectors/connector-write-registry.ts";
const D42_DIFF = "packages/gateway/src/connectors/connector-writes/diff.ts";
export const D42_LITERAL_RE = /\.write\.prepare\b/g;
export const D42_NAMES: ReadonlyArray<readonly [RegExp, readonly string[]]> = [
  [/\binjectBoundFields\b/g, [D42_STEP, D42_EXECUTOR]],
  [/\bwithPinnedField\b/g, [D42_PINNED, D42_EXECUTOR]],
  [/\bwriteGatewayFields\b/g, [D42_FIELDS, D42_STEP, D42_PINNED]],
  [/\brunPrepareStep\b/g, [D42_STEP, D42_EXECUTOR]],
  [/\bisPrepareActionType\b/g, [D42_STEP, D42_EXECUTOR, D42_REGISTRY]],
  [/\bisPrepareToolId\b/g, [D42_TOOLS, D42_REGISTRY, D42_WRITE_REGISTRY]],
  [/\brenderUnifiedDiff\b/g, [D42_STEP, D42_DIFF]],
  [/\bPREPARE_TOOL_IDS\b/g, [D42_TOOLS, D42_TYPES, D42_EXECUTOR, D42_REGISTRY]],
  [/\b(?:writeTable|WriteTable)\b/g, [D42_EXECUTOR]],
  [/\bprepareToolIds\b/g, [D42_STEP, D42_TOOLS, D42_TYPES, D42_EXECUTOR, D42_REGISTRY]],
];
