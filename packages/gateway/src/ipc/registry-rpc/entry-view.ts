/** How a registry entry's versions are ordered and its measured quality is shown, for search and info. */

import {
  type RegistryExtensionEntry,
  type RegistryVersionEntry,
  readVersionQuality,
} from "@nimbus-dev/registry-format";

/** Versions of an entry, semver-newest first (across channels). */
export function versionsNewestFirst(
  entry: RegistryExtensionEntry,
): Array<[string, RegistryVersionEntry]> {
  return Object.entries(entry.versions).sort(([a], [b]) => Bun.semver.order(b, a));
}

/**
 * The longest `qualityInvalid` reason a client is shown. The reason can quote the malformed value's
 * own key names, which whoever wrote the signed index chose; the cap keeps a hostile one small.
 */
const QUALITY_INVALID_MAX_CHARS = 200;

/** A version's registry-measured quality as clients see it: the totals, or `null` when not scored. */
export type QualityView = { score: number; cases: number; passed: number } | null;

/**
 * Project a version entry's RAW `quality` (signed bytes the index carries unchecked) through the
 * format's reader. Never throws: a malformed value is `null` plus the reason, so it cannot fail a
 * search or an info call.
 */
export function qualityOf(v: RegistryVersionEntry): {
  quality: QualityView;
  qualityInvalid?: string;
} {
  const q = readVersionQuality(v);
  switch (q.state) {
    case "scored":
      return {
        quality: { score: q.quality.score, cases: q.quality.cases, passed: q.quality.passed },
      };
    case "invalid":
      return { quality: null, qualityInvalid: q.reason.slice(0, QUALITY_INVALID_MAX_CHARS) };
    default:
      return { quality: null };
  }
}
