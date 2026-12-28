// `nimbus deps <subcommand>` (Phase 12): `update` ships in slice 7; slice 8 adds `audit-history`.

import { DEPS_AUDIT_HISTORY_USAGE, runDepsAuditHistoryCli } from "./deps-audit-history.ts";
import { DEPS_UPDATE_USAGE, runDepsUpdateCli } from "./deps-update.ts";

export const DEPS_USAGE = [
  "Usage: nimbus deps <subcommand>",
  "  update [<pkg>] [--service <id>] [--offline] [--json]",
  "                    what each open Dependabot/Renovate PR changes for you, and its risk score",
  "  audit-history <pkg> [--service <id>] [--json]",
  "                    each version of a package per repository, how long it was in place, incidents after it",
].join("\n");

type SubcommandRun = (rest: string[]) => Promise<void>;

const SUBCOMMANDS: Readonly<Record<string, { readonly usage: string }>> = {
  update: { usage: DEPS_UPDATE_USAGE },
  "audit-history": { usage: DEPS_AUDIT_HISTORY_USAGE },
};

/** `runUpdate` and `runAuditHistory` are the gateway-contacting runs; tests pass their own. */
export async function runDeps(
  args: string[],
  runUpdate: SubcommandRun = runDepsUpdateCli,
  runAuditHistory: SubcommandRun = runDepsAuditHistoryCli,
): Promise<void> {
  const [sub, ...rest] = args;
  if (sub === undefined || sub === "help" || sub === "--help" || sub === "-h") {
    process.stdout.write(`${DEPS_USAGE}\n`);
    return;
  }
  const known = Object.hasOwn(SUBCOMMANDS, sub) ? SUBCOMMANDS[sub] : undefined;
  if (known === undefined) throw new Error(`unknown deps subcommand '${sub}'\n${DEPS_USAGE}`);
  if (rest.includes("--help") || rest.includes("-h")) {
    process.stdout.write(`${known.usage}\n`);
    return;
  }
  await (sub === "update" ? runUpdate : runAuditHistory)(rest);
}
