/**
 * `nimbus extension clone <id> [--registry <name>] [--version <v>] [--into <dir>] [--publisher <id>]
 * [--json]`: an editable copy of a published extension. The gateway fetches the package through
 * the verified registry chain (`registry.cloneSource`) and stages it; this command never installs
 * and never touches the network itself. It checks the staged path's shape before touching it,
 * hashes the bytes it read against the reply, unpacks them into a private work directory, copies
 * the package files into `--into`, strips the original publisher's identity (`signature`,
 * `publisher`) and records where the copy came from in `CLONED_FROM.md`.
 *
 * A licence never refuses a clone (owner ruling R6): an absent, malformed or non-OSI licence
 * warns. Every string from the reply or the manifest is printed through `clean`.
 */

import { readManifestRepository } from "@nimbus-dev/registry-format";
import { type CloneDeps, CloneRefusal } from "./extension-clone/context.ts";
import { writeCopy } from "./extension-clone/copy.ts";
import { buildPlan, parseArgs, USAGE } from "./extension-clone/plan.ts";
import {
  type CloneResult,
  dropsFunding,
  humanLines,
  jsonReport,
  licenseView,
} from "./extension-clone/report.ts";
import { fetchSource, takeStagedArchive } from "./extension-clone/source.ts";

export type { CloneDeps } from "./extension-clone/context.ts";
export { isStrictlyInside } from "./extension-clone/copy.ts";

// ---- the command -----------------------------------------------------------------------------

async function clone(args: readonly string[], deps: CloneDeps): Promise<number> {
  const raw = parseArgs(args);
  if (raw === undefined) {
    deps.err(USAGE);
    return 2;
  }
  const plan = buildPlan(raw, deps.cwd);
  const src = await fetchSource(deps.client, plan);
  const bytes = takeStagedArchive(src);
  const inspected = await writeCopy(plan, src, bytes, deps);
  const result: CloneResult = {
    license: licenseView(inspected.manifest),
    repository: readManifestRepository(inspected.manifest) ?? null,
    fundingRemoved: dropsFunding(inspected.manifest, plan),
  };
  if (plan.json) deps.log(jsonReport(plan, src, result));
  else deps.log(`${humanLines(plan, src, result).join("\n")}\n`);
  return 0;
}

/** Exit 0 on success; 1 for a refused or failed clone; 2 for usage or an unusable `--into`. */
export async function runExtensionClone(args: readonly string[], deps: CloneDeps): Promise<number> {
  try {
    return await clone(args, deps);
  } catch (e) {
    if (!(e instanceof CloneRefusal)) throw e;
    deps.err(`${e.message}\n`);
    return e.exitCode;
  }
}
