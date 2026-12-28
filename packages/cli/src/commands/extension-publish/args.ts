/** `nimbus extension publish`'s argv. */

import type { RegistryChannel } from "@nimbus-dev/registry-format";
import { PublishError } from "./context.ts";

export const USAGE =
  "Usage: nimbus extension publish <dir> --registry-repo <owner/repo> [--clone <path>] [--channel stable|beta] [--statement <file>]... [--no-pr]\n";

const REPO_RE = /^[A-Za-z0-9][A-Za-z0-9-]*\/[A-Za-z0-9._-]+$/;

export interface PublishArgs {
  dir: string;
  repo: string;
  clone: string | undefined;
  channel: RegistryChannel;
  noPr: boolean;
  /** `--statement` files, in order. */
  statements: string[];
}

export function parsePublishArgs(args: string[]): PublishArgs {
  const positional: string[] = [];
  const options = new Map<string, string>();
  const statements: string[] = [];
  let noPr = false;
  for (let i = 0; i < args.length; i++) {
    const a = args[i] as string;
    if (a === "--registry-repo" || a === "--clone" || a === "--channel" || a === "--statement") {
      const v = args[i + 1];
      if (v === undefined || v.startsWith("--")) throw new PublishError(`${a} needs a value`);
      if (a === "--statement") statements.push(v);
      else options.set(a, v);
      i++;
    } else if (a === "--no-pr") {
      noPr = true;
    } else if (a.startsWith("--")) {
      throw new PublishError(`unknown option ${a}`);
    } else {
      positional.push(a);
    }
  }
  return finishPublishArgs(positional, options, noPr, statements);
}

/** The checks that run once every flag is read: the directory, the repository and the channel. */
function finishPublishArgs(
  positional: readonly string[],
  options: ReadonlyMap<string, string>,
  noPr: boolean,
  statements: string[],
): PublishArgs {
  const [dir] = positional;
  if (dir === undefined || positional.length !== 1) throw new PublishError("publish needs <dir>");
  const repo = options.get("--registry-repo");
  if (repo === undefined) throw new PublishError("--registry-repo <owner/repo> is required");
  // A repo part of only dots (`.`, `..`) is a path, not a repository.
  if (!REPO_RE.test(repo) || /^\.+$/.test(repo.split("/")[1] ?? "")) {
    throw new PublishError(`--registry-repo ${repo} is not <owner>/<repo>`);
  }
  const channel = options.get("--channel") ?? "stable";
  if (channel !== "stable" && channel !== "beta") {
    throw new PublishError("--channel must be stable or beta");
  }
  return { dir, repo, clone: options.get("--clone"), channel, noPr, statements };
}
