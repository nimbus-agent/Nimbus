/** The key a loaded model is recorded under. */

import type { LlmModelInfo } from "../../../ipc/types";

export function loadedKeyFor(m: LlmModelInfo): string {
  return `${m.provider}:${m.modelName}`;
}
