/** `registry.search`: the entries of the registries that match a query, with what is known about each. */

import { publisherKeyFingerprint } from "@nimbus-dev/registry-format";
import { bareTargets, readIndexes } from "../../extensions/registry/registry-resolve.ts";
import { listRegistries } from "../../extensions/registry/registry-store.ts";
import { blocksFor } from "../../extensions/trust/trust-blocks.ts";
import {
  type VerifiedPublisher,
  verifiedPublisherFor,
} from "../../extensions/trust/verified-publisher.ts";
import { type QualityView, qualityOf, versionsNewestFirst } from "./entry-view.ts";
import { optionalBooleanParam, requireFetch, stringParam } from "./params.ts";
import type { Hit, RegistryRpcOptions } from "./types.ts";

export async function handleSearch(
  rec: Record<string, unknown> | undefined,
  o: RegistryRpcOptions,
): Promise<Hit> {
  const needle = stringParam(rec, "query").toLowerCase();
  const includeBuiltin = optionalBooleanParam(rec, "includeBuiltin");
  const deps = { ...requireFetch(o.fetch), db: o.db };
  // Without the flag: the owner's added registries only (the CLI's documented behaviour). With it:
  // exactly what a bare `install <id>` resolves, the built-in registry included unless air gap skips it.
  const bare = includeBuiltin ? bareTargets(deps) : undefined;
  const read = await readIndexes(deps, bare?.targets ?? listRegistries(o.db));
  const results: Array<{
    registry: string;
    id: string;
    name: string;
    publisherId: string;
    latestStable: string | null;
    latestBeta: string | null;
    /** I48: the publisher key is revoked, or the newest offered version is taken down. */
    blocked: boolean;
    /** R6: the current Nimbus verification lists the index's key for this publisher. */
    verifiedPublisher: VerifiedPublisher | null;
    /** The offered version's registry-measured quality, or `null` (unscored or malformed). */
    quality: QualityView;
  }> = [];
  for (const { reg, index } of read.ok) {
    for (const [id, entry] of Object.entries(index.extensions)) {
      const versions = versionsNewestFirst(entry);
      const newest = versions[0];
      if (newest === undefined) continue;
      const name = newest[1].name;
      const hay = [id, name, entry.publisher.id].map((v) => v.toLowerCase());
      if (!hay.some((h) => h.includes(needle))) continue;
      const stable = versions.find(([, v]) => v.channel === "stable");
      const beta = versions.find(([, v]) => v.channel === "beta");
      const [offered, offeredEntry] = stable ?? beta ?? newest;
      const subject = {
        extensionId: id,
        version: offered,
        publisherId: entry.publisher.id,
        keyFingerprint: publisherKeyFingerprint(entry.publisher.key),
        source: { registry: reg.name, rootFingerprint: reg.rootFingerprint },
      };
      const blocked = blocksFor(o.db, subject).length > 0;
      results.push({
        registry: reg.name,
        id,
        name,
        publisherId: entry.publisher.id,
        latestStable: stable?.[0] ?? null,
        latestBeta: beta?.[0] ?? null,
        blocked,
        verifiedPublisher: verifiedPublisherFor(o.db, subject),
        quality: qualityOf(offeredEntry).quality,
      });
    }
  }
  return {
    kind: "hit",
    value: {
      results,
      errors: read.errors,
      ...(bare === undefined ? {} : { builtinSkippedForAirGap: bare.builtinSkippedForAirGap }),
    },
  };
}
