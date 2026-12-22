import {
  DEFAULT_BUILD,
  DEFAULT_IO,
  type MaintainBuild,
  type MaintainIo,
} from "../lib/maintain-shared.ts";

export type { MaintainBuild, MaintainIo } from "../lib/maintain-shared.ts";

import { runMaintainSubcommand } from "./maintain-run.ts";
import { maintainAdd } from "./registry-maintain/add.ts";
import {
  maintainBlock,
  maintainRemove,
  maintainSetReportUrl,
} from "./registry-maintain/index-edits.ts";
import { maintainInit } from "./registry-maintain/init.ts";
import { maintainSetLivenessKey } from "./registry-maintain/liveness-key.ts";

const USAGE =
  "Usage: nimbus registry maintain init <dir> [--key <path>] [--force] [--report-url <https url>] [--github [--liveness-key <path>] [--action-ref <40-hex>] [--site <path>] [--default-branch <name>] [--no-publisher-namespace]] | add <dir> <package.tgz|extension-dir> [--channel stable|beta] [--statement <file>]... [--scores <scores.json>] [--key <path>] | remove <dir> <id>[@<version>] [--key <path>] | revoke-key (<dir> | --github <clone>) <fingerprint> --publisher <id> --reason <text> [--key <path>] | takedown (<dir> | --github <clone>) <id>[@<version>] --reason <text> [--publisher <id>] [--key <path>] | set-report-url <dir> <https url> [--key <path>] | set-liveness-key <dir> (<public key> | --generate [--liveness-key <path>] [--force]) [--key <path>] (--generate: keep the key file outside every clone of the registry repo)\n";

export async function runRegistryMaintain(
  args: string[],
  io: MaintainIo = DEFAULT_IO,
  build: MaintainBuild = DEFAULT_BUILD,
): Promise<number> {
  return await runMaintainSubcommand(
    args,
    {
      init: (a) => maintainInit(a, io, build),
      add: (a) => maintainAdd(a, io),
      remove: (a) => maintainRemove(a, io),
      "revoke-key": (a) => maintainBlock("key.revoke", a, io),
      takedown: (a) => maintainBlock("extension.takedown", a, io),
      "set-report-url": (a) => maintainSetReportUrl(a, io),
      "set-liveness-key": (a) => maintainSetLivenessKey(a, io),
    },
    USAGE,
    io.stderr,
  );
}
