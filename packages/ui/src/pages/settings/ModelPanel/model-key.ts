import type { LlmModelInfo } from "../../../ipc/types";

export function loadedKeyFor(m: LlmModelInfo): string {
  return `${m.provider}:${m.modelName}`;
}
