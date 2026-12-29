/** The key a loaded model is recorded under. */

import type { LlmModelInfo } from "../../../ipc/types";

export function loadedKeyFor(m: Pick<LlmModelInfo, "provider" | "modelName">): string {
  return `${m.provider}:${m.modelName}`;
}
