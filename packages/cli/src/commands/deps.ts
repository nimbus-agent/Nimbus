// `nimbus deps <subcommand>` (Phase 12): `update` ships in slice 7; slice 8 adds `audit-history`.

import { DEPS_UPDATE_USAGE, runDepsUpdateCli } from "./deps-update.ts";

export const DEPS_USAGE = [
  "Usage: nimbus deps <subcommand>",
  "  update [<pkg>] [--service <id>] [--offline] [--json]",
  "                    what each open Dependabot/Renovate PR changes for you, and its risk score",
].join("\n");

/** `runUpdate` is the gateway-contacting `update` run; tests pass their own. */
export async function runDeps(
  args: string[],
  runUpdate: (rest: string[]) => Promise<void> = runDepsUpdateCli,
): Promise<void> {
  const [sub, ...rest] = args;
  if (sub === undefined || sub === "help" || sub === "--help" || sub === "-h") {
    process.stdout.write(`${DEPS_USAGE}\n`);
    return;
  }
  if (sub === "update") {
    if (rest.includes("--help") || rest.includes("-h")) {
      process.stdout.write(`${DEPS_UPDATE_USAGE}\n`);
      return;
    }
    await runUpdate(rest);
    return;
  }
  throw new Error(`unknown deps subcommand '${sub}'\n${DEPS_USAGE}`);
}
