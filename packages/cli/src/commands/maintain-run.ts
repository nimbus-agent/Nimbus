/** How the `maintain` command families run a subcommand: which exit code and stream each end uses. */

import { RegistryError } from "@nimbus-dev/registry-format";
import { MaintainError } from "../lib/maintain-shared.ts";

export type MaintainHandler = (args: string[]) => void | Promise<void>;

/**
 * 0 on success; 2 for a usage problem (no such subcommand) or a refusal (`MaintainError`,
 * `RegistryError`); 1 for anything unexpected. Failures go to `stderr` only.
 */
export async function runMaintainSubcommand(
  args: string[],
  handlers: Readonly<Record<string, MaintainHandler>>,
  usage: string,
  stderr: (text: string) => void,
): Promise<number> {
  const [sub, ...rest] = args;
  const handler = sub === undefined ? undefined : handlers[sub];
  if (handler === undefined) {
    stderr(usage);
    return 2;
  }
  try {
    await handler(rest);
    return 0;
  } catch (e) {
    if (e instanceof MaintainError || e instanceof RegistryError) {
      stderr(`${e.message}\n`);
      return 2;
    }
    stderr(`${e instanceof Error ? e.message : String(e)}\n`);
    return 1;
  }
}
