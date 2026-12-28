/** Writes the version and its statements onto a publish branch and commits them byte for byte. */

import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  type PublishVerdict,
  type TrustStatement,
  trustStatementId,
} from "@nimbus-dev/registry-format";
import { git, type PublishDeps, PublishError } from "./context.ts";

/** Applied to every `git add`/`git commit`, so the committed bytes are the bytes on disk. */
const RAW_BYTES = ["-c", "core.autocrlf=false", "-c", "core.eol=lf"];

/** `-c user.name` / `-c user.email` for whichever of the two the author's git does not set. */
async function identityArgs(
  deps: PublishDeps,
  clone: string,
  publisherId: string,
): Promise<string[]> {
  const has = async (key: string): Promise<boolean> => {
    const r = await deps.runTool("git", ["config", "--get", key], { cwd: clone });
    return r.code === 0 && r.stdout.trim() !== "";
  };
  const out: string[] = [];
  if (!(await has("user.name"))) {
    out.push("-c", `user.name=${publisherId} (nimbus extension publish)`);
  }
  if (!(await has("user.email"))) {
    out.push("-c", `user.email=${publisherId}@nimbus-publish.invalid`);
  }
  return out;
}

const files = (v: PublishVerdict): string[] =>
  ["manifest.json", "package.tgz", "publish-request.json"].map(
    (f) => `extensions/${v.id}/${v.version}/${f}`,
  );

/** Where a statement goes in the registry repository: named by its statement id. */
const statementFile = (s: TrustStatement): string => `statements/${trustStatementId(s)}.json`;

export async function commitBranch(
  deps: PublishDeps,
  clone: string,
  defaultBranch: string,
  branch: string,
  v: PublishVerdict,
  bytes: { manifest: Uint8Array; package: Uint8Array; request: Uint8Array },
  statements: readonly TrustStatement[],
): Promise<void> {
  const exists = await deps.runTool(
    "git",
    ["cat-file", "-e", `origin/${defaultBranch}:extensions/${v.id}/${v.version}`],
    { cwd: clone },
  );
  if (exists.code === 0) {
    throw new PublishError(
      `extensions/${v.id}/${v.version} is already on ${defaultBranch}, waiting to be signed`,
    );
  }
  const taken = await deps.runTool(
    "git",
    ["rev-parse", "--verify", "--quiet", `refs/heads/${branch}`],
    { cwd: clone },
  );
  if (taken.code === 0) {
    throw new PublishError(
      `branch ${branch} already exists in ${clone}; delete it or use another clone`,
    );
  }
  await git(deps, clone, ["switch", "--no-track", "-c", branch, `origin/${defaultBranch}`]);
  const dest = join(clone, "extensions", ...v.id.split("/"), v.version);
  mkdirSync(dest, { recursive: true });
  writeFileSync(join(dest, "manifest.json"), bytes.manifest);
  writeFileSync(join(dest, "package.tgz"), bytes.package);
  writeFileSync(join(dest, "publish-request.json"), bytes.request);
  if (statements.length > 0) mkdirSync(join(clone, "statements"), { recursive: true });
  for (const s of statements) {
    writeFileSync(join(clone, ...statementFile(s).split("/")), `${JSON.stringify(s, null, 2)}\n`);
  }
  await git(deps, clone, [
    ...RAW_BYTES,
    "add",
    "--",
    ...files(v),
    ...statements.map(statementFile),
  ]);
  const identity = await identityArgs(deps, clone, v.publisher.id);
  await git(deps, clone, [
    ...RAW_BYTES,
    ...identity,
    "commit",
    "-m",
    `Publish ${v.id}@${v.version}`,
  ]);
}
