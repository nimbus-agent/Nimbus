import { isValidationError } from "@mastra/core/tools";

export type ToolExecute = (input: unknown, context?: unknown) => Promise<unknown>;

/** The library appends the call's own arguments to its message; they do not belong in an error. */
const ARGUMENTS_MARKER = "\n\nProvided arguments:";

/**
 * Mastra answers input its schema refuses with a VALUE (`{ error: true, message, validationErrors }`)
 * instead of throwing, and the tool never runs. Read as a result, that said a write was done when
 * nothing had been sent, so it is thrown here, where every door to a connector passes.
 */
function assertNotRefusedInput(toolId: string, result: unknown): void {
  if (!isValidationError(result)) return;
  const message = typeof result.message === "string" ? result.message : "";
  const reason = message.split(ARGUMENTS_MARKER, 1)[0]?.trim() ?? "";
  throw new Error(reason === "" ? `Tool ${toolId} refused its input` : reason);
}

/** Run one resolved connector tool: bounded by `timeoutMs`, and rejecting when its input was refused. */
export async function runToolCall(
  toolId: string,
  execute: ToolExecute,
  input: unknown,
  timeoutMs: number,
): Promise<unknown> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const result = await Promise.race([
    execute(input, {}),
    new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => {
        reject(new Error(`Tool ${toolId} exceeded ${timeoutMs}ms timeout`));
      }, timeoutMs);
    }),
  ]).finally(() => {
    if (timer !== undefined) clearTimeout(timer);
  });
  assertNotRefusedInput(toolId, result);
  return result;
}
