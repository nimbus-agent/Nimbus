/** The commands that change a signed index in place: remove, the two blocks and the report URL. */

import {
  alreadyCarried,
  type RegistryIndex,
  type RegistryRequest,
  signRegistryRequest,
} from "@nimbus-dev/registry-format";
import {
  httpsUrl,
  loadSeed,
  MaintainError,
  type MaintainIo,
  parseArgs,
  requestFrom,
  splitIdVersion,
  writeRequestJson,
} from "../../lib/maintain-shared.ts";
import { keyPathOf, loadOwnedIndex, resign } from "./owned-index.ts";

export async function maintainRemove(args: string[], io: MaintainIo): Promise<void> {
  const p = parseArgs(args, ["--key"], []);
  const [dir, ref] = p.positional;
  if (dir === undefined || ref === undefined || p.positional.length !== 2) {
    throw new MaintainError("remove needs <dir> <id>[@<version>]");
  }
  const seed = loadSeed(keyPathOf(p));
  const index = loadOwnedIndex(dir, seed);
  const { id, version } = splitIdVersion(ref);
  const existing = index.extensions[id];
  if (existing === undefined) throw new MaintainError(`${id} is not in this registry`);
  const { [id]: _dropped, ...others } = index.extensions;
  let extensions: RegistryIndex["extensions"] = others;
  if (version !== undefined) {
    if (existing.versions[version] === undefined) {
      throw new MaintainError(`${id}@${version} is not in this registry`);
    }
    const { [version]: _gone, ...left } = existing.versions;
    if (Object.keys(left).length > 0) {
      extensions = { ...others, [id]: { publisher: existing.publisher, versions: left } };
    }
  }
  const next = await resign(dir, seed, index, extensions);
  const what = version === undefined ? id : `${id}@${version}`;
  io.stdout(`removed ${what}; sequence ${String(next.sequence)}\n`);
}

/**
 * `--github <clone>`: the root key lives only in the registry's CI, so the request is written as
 * `trust-requests/<name>.json` for a pull request; the sign job signs it on merge, behind the
 * `registry-signing` environment's approval. No git command runs here.
 */
function writeRequestFile(clone: string, req: RegistryRequest, io: MaintainIo): void {
  const { path, status } = writeRequestJson(clone, "trust-requests", req);
  if (status === "same") {
    io.stdout(`${path} already requested; nothing written\n`);
    return;
  }
  io.stdout(
    `wrote ${path}\n` +
      "Commit it on a branch and open a pull request against the registry. On merge, the sign workflow signs it with the registry root key (after the registry-signing approval) and every client that installed from this registry applies it.\n",
  );
}

export async function maintainBlock(
  kind: "key.revoke" | "extension.takedown",
  args: string[],
  io: MaintainIo,
): Promise<void> {
  const p = parseArgs(args, ["--key", "--github", "--publisher", "--reason"], []);
  const github = p.options.get("--github");
  const needed = github === undefined ? 2 : 1;
  if (p.positional.length !== needed) {
    const subject = kind === "key.revoke" ? "<fingerprint>" : "<id>[@<version>]";
    throw new MaintainError(
      `${kind === "key.revoke" ? "revoke-key" : "takedown"} needs (<dir> | --github <clone>) ${subject}`,
    );
  }
  const subject = p.positional[needed - 1] as string;
  const req = requestFrom(kind, p, subject);
  if (github !== undefined) {
    writeRequestFile(github, req, io);
    return;
  }
  const dir = p.positional[0] as string;
  const seed = loadSeed(keyPathOf(p));
  const index = loadOwnedIndex(dir, seed);
  if (alreadyCarried(index, req)) {
    io.stdout("this registry's index already carries that block; nothing changed\n");
    return;
  }
  const statement = await signRegistryRequest(req, index, seed, new Date().toISOString());
  const existing = Array.isArray(index.statements) ? index.statements : [];
  const next = await resign(dir, seed, index, index.extensions, {
    statements: [...existing, statement],
  });
  io.stdout(`signed ${statement.kind} into the index; sequence ${String(next.sequence)}\n`);
}

export async function maintainSetReportUrl(args: string[], io: MaintainIo): Promise<void> {
  const p = parseArgs(args, ["--key"], []);
  const [dir, raw] = p.positional;
  if (dir === undefined || raw === undefined || p.positional.length !== 2) {
    throw new MaintainError("set-report-url needs <dir> <https url>");
  }
  const reportUrl = httpsUrl(raw, "the report URL");
  const seed = loadSeed(keyPathOf(p));
  const index = loadOwnedIndex(dir, seed);
  const next = await resign(dir, seed, index, index.extensions, { reportUrl });
  io.stdout(`report URL set; sequence ${String(next.sequence)}\n`);
}
