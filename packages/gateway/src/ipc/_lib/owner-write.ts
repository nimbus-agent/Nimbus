/** What the doors to the owner's own writes share. The words of a refusal stay with each door. */
import { stripLineStructureChars } from "../../agents/_lib/render.ts";
import { beforeReplyJson } from "../../connectors/connector-writes/before-select.ts";
import type { ToolExecutor } from "../../engine/executor.ts";
import type { ActionResult, PlannedAction } from "../../engine/types.ts";

/** The owner's executor for one call, on the asking connection; throws until bound (I41). */
export type MakeOwnerWriteExecutor = (opts: {
  readonly clientId: string;
  readonly onNonHuman: () => void;
  readonly onAsk: () => void;
}) => Pick<ToolExecutor, "execute">;

export interface OwnerWriteRun {
  readonly result: ActionResult;
  /** An approval was refused because no person gave it. */
  readonly nonHuman: boolean;
  /** A prompt was put to the owner. */
  readonly asked: boolean;
}

export async function runOwnerWrite(
  makeExecutor: MakeOwnerWriteExecutor,
  clientId: string,
  action: PlannedAction,
): Promise<OwnerWriteRun> {
  let nonHuman = false;
  let asked = false;
  const executor = makeExecutor({
    clientId,
    onNonHuman: () => {
      nonHuman = true;
    },
    onAsk: () => {
      asked = true;
    },
  });
  const result = await executor.execute(action);
  return { result, nonHuman, asked };
}

/** A vendor error the tool reported (`isError: true`), as its text; `undefined` when there is none. */
export function reportedError(result: unknown): string | undefined {
  if (result === null || typeof result !== "object" || Array.isArray(result)) return undefined;
  const rec = result as Record<string, unknown>;
  if (rec["isError"] !== true) return undefined;
  try {
    beforeReplyJson(result);
  } catch (err) {
    return err instanceof Error ? err.message : String(err);
  }
  return "the connector reported an error";
}

const ERROR_TEXT_MAX = 500;

/** Control characters become spaces; bidi, format and line-separator characters are dropped (the brief's rule). */
export function cleanErrorText(message: string): string {
  return stripLineStructureChars(message.replaceAll(/\p{Cc}/gu, " ")).slice(0, ERROR_TEXT_MAX);
}
