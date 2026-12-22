/** Turning per-person weights into ranked owners, and the ids of file and directory entities. */

/** Every ancestor directory of a root-relative path, nearest first, with the
 * repo root itself represented as `""`. */
export function directoryAncestors(filePath: string): string[] {
  const parts = filePath.split("/").filter((s) => s !== "");
  const out: string[] = [];
  for (let i = parts.length - 1; i > 0; i -= 1) {
    out.push(parts.slice(0, i).join("/"));
  }
  out.push("");
  return out;
}

/**
 * Weighted totals → emitted shares.
 *
 * The input is a map of weighted line TOTALS, never of per-file shares, and the
 * division happens once here at the end. That ordering is the whole point of a
 * rollup: averaging a directory's per-file shares would give a 3-line file the
 * same say as a 3,000-line one, so a one-line typo fix in a stub could out-vote
 * the author of the module beside it.
 *
 * `totalOwners` is the count BEFORE thresholding and capping, so truncation is
 * reportable rather than silent. Ties break on external id ascending, which is
 * uniform because every id is TEXT — `person.id` is `TEXT PRIMARY KEY`
 * (`index/unified-item-v3-sql.ts`) and the fallback is `git:<email>`.
 */
export function rankOwners(
  weights: ReadonlyMap<string, number>,
  minShare: number,
  maxOwners: number,
): {
  readonly emitted: { externalId: string; share: number }[];
  readonly totalOwners: number;
  readonly aboveFloor: number;
  readonly totalWeight: number;
} {
  let totalWeight = 0;
  for (const w of weights.values()) totalWeight += w;
  const totalOwners = weights.size;
  if (totalWeight <= 0) return { emitted: [], totalOwners, aboveFloor: 0, totalWeight: 0 };

  // `aboveFloor` is captured BETWEEN the floor and the cap, and that ordering is the
  // whole fix. Reporting `emitted.length < totalOwners` as truncation conflated two
  // unrelated facts: owners excluded by `min_share` (a policy the reader chose) and
  // owners dropped by `max_owners_per_path` (a display cap the reader did not).
  const survivors = [...weights.entries()]
    .map(([externalId, w]) => ({ externalId, share: w / totalWeight }))
    .filter((e) => e.share >= minShare)
    .sort((a, b) =>
      b.share !== a.share ? b.share - a.share : a.externalId.localeCompare(b.externalId),
    );

  return {
    emitted: survivors.slice(0, Math.max(0, maxOwners)),
    totalOwners,
    aboveFloor: survivors.length,
    totalWeight,
  };
}

/**
 * The owner-count facts recorded on every ownable entity (`source_file`, `directory`,
 * `service`).
 *
 * One constructor for all three sites on purpose. `truncated` means the CAP bound —
 * `max_owners_per_path` dropped someone who cleared the floor — and NOTHING else. Its
 * predecessor compared against `totalOwners`, so it also fired whenever `min_share`
 * excluded a contributor, which made "showing top N of M" a claim the data did not
 * support. Two call sites computed that independently and both were wrong the same way.
 */
export function ownerCountsMetadata(ranked: ReturnType<typeof rankOwners>): {
  ownerCount: number;
  ownersAboveFloor: number;
  truncated: boolean;
  totalWeightedLines: number;
} {
  return {
    ownerCount: ranked.totalOwners,
    ownersAboveFloor: ranked.aboveFloor,
    truncated: ranked.emitted.length < ranked.aboveFloor,
    totalWeightedLines: ranked.totalWeight,
  };
}

/**
 * The `source_file` external id. EXPORTED because `resolveFileByRemote` must build the
 * same string to look one up, and a second formatter is a second thing to keep in step —
 * `syncCodeSymbolGraph` already builds this byte-identically and the convergence is
 * deliberate (see `collectFileScopeForRoot`).
 */
export function fileExternalId(root: string, path: string): string {
  return `file:${root}:${path}`;
}
export function dirExternalId(root: string, path: string): string {
  return `dir:${root}:${path}`;
}
