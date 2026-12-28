/** `registry.cloneSource`: the trust feed refreshed, then install's verified chain up to the archive. */

import { cloneRegistrySource } from "../../extensions/registry/clone-source.ts";
import { freshenTrustFeed } from "../../extensions/trust/trust-freshen.ts";
import { RpcMethodError } from "../server/rpc-error.ts";
import { requireFetch, stringParam } from "./params.ts";
import type { Hit, RegistryRpcOptions } from "./types.ts";

/**
 * `registry.cloneSource` (`nimbus extension clone`): the verified chain of an install (I44) with no
 * publisher-key decision, no approval and no install; the archive is staged under
 * `cloneStagingDir` and its path returned.
 */
export async function handleCloneSource(
  rec: Record<string, unknown> | undefined,
  o: RegistryRpcOptions,
): Promise<Hit> {
  const id = stringParam(rec, "id");
  const registry = rec?.["registry"] === undefined ? undefined : stringParam(rec, "registry");
  const version = rec?.["version"] === undefined ? undefined : stringParam(rec, "version");
  const fetch = requireFetch(o.fetch);
  if (o.cloneStagingDir === undefined || o.cloneStagingDir.trim() === "") {
    throw new RpcMethodError(-32603, "Gateway has no data directory for clone staging");
  }
  // Fresh before acting (I48), as `registry.install`: a takedown published since the last hourly
  // fetch should refuse this clone. Unreachable: proceed on stored state.
  await freshenTrustFeed(o.trustFeed, o.db, Date.now());
  const value = await cloneRegistrySource(
    { db: o.db, fetch },
    {
      id,
      ...(registry === undefined ? {} : { registry }),
      ...(version === undefined ? {} : { version }),
    },
    o.cloneStagingDir,
  );
  return { kind: "hit", value };
}
