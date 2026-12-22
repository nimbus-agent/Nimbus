/** What the registry already holds: the verified signed index, the enforced config and the statements it admits. */

import {
  codeUnitCompare,
  effectiveRegistryConfig,
  type PublishVerdict,
  parseRegistryConfig,
  parseRegistryIndex,
  type RegistryConfig,
  type RegistryIndex,
  verifyRegistryIndexSelf,
} from "@nimbus-dev/registry-format";
import { admitAllStatements, readStatementArgs } from "../../lib/statement-files.ts";
import { type PublishDeps, PublishError } from "./context.ts";
import { PAGES } from "./registry-clone.ts";

/** `git show <rev>:<path>`, or `undefined` when the path is not there. */
async function showFile(
  deps: PublishDeps,
  clone: string,
  rev: string,
  path: string,
): Promise<Uint8Array | undefined> {
  const r = await deps.runTool("git", ["show", `${rev}:${path}`], { cwd: clone });
  return r.code === 0 ? r.stdoutBytes : undefined;
}

/** The signed index on `gh-pages`, verified against its own root key before anything trusts it. */
export async function readSignedIndex(
  deps: PublishDeps,
  clone: string,
  repo: string,
): Promise<RegistryIndex> {
  const bytes = await showFile(deps, clone, `origin/${PAGES}`, "index.json");
  if (bytes === undefined) {
    throw new PublishError(`registry not initialised: ${repo}'s ${PAGES} has no index.json`);
  }
  const index = parseRegistryIndex(bytes);
  await verifyRegistryIndexSelf(index);
  return index;
}

/**
 * The config the sign job enforces: the stricter of `gh-pages`'s and the default branch's, exactly
 * as the registry action's `check` reads it (`effectiveRegistryConfig`).
 */
export async function readConfig(
  deps: PublishDeps,
  clone: string,
  defaultBranch: string,
): Promise<RegistryConfig> {
  const at = async (rev: string): Promise<RegistryConfig | undefined> => {
    const bytes = await showFile(deps, clone, rev, "nimbus-registry.json");
    return bytes === undefined ? undefined : parseRegistryConfig(bytes);
  };
  return effectiveRegistryConfig(await at(`origin/${PAGES}`), await at(`origin/${defaultBranch}`));
}

/**
 * The publisher's other extensions the index still binds to a different key. Clients that trust
 * only the new key see them as a key conflict until each is republished under it.
 */
export function siblingsOnOtherKeys(index: RegistryIndex, v: PublishVerdict): string[] {
  return Object.entries(index.extensions)
    .filter(
      ([id, e]) =>
        id !== v.id && e.publisher.id === v.publisher.id && e.publisher.key !== v.publisher.key,
    )
    .map(([id]) => id)
    .sort(codeUnitCompare);
}

/** The `--statement` files, read before anything else; an unreadable one is a refusal. */
export function statementArgs(paths: readonly string[]): unknown[] {
  try {
    return readStatementArgs(paths);
  } catch (e) {
    throw new PublishError((e as Error).message);
  }
}

/** Every given statement admitted (or already in the index); otherwise a refusal naming each. */
export function admitStatements(index: RegistryIndex, values: readonly unknown[]) {
  try {
    return admitAllStatements(index, values);
  } catch (e) {
    throw new PublishError((e as Error).message);
  }
}
