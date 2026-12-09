/**
 * The manifest's optional `contractVersions`: the contract versions an extension declares it
 * speaks, as strings. A version is a canonical positive decimal integer (no leading zero, no
 * sign, no fraction), the same rule as the Nimbus extension spec §3.
 *
 * The digit class is spelled `[0-9]`, never `\d`: `\d` is ASCII-only in a plain JS regex today,
 * but a `u`/`v` flag or a port to another engine can widen it, and a non-ASCII digit such as
 * Arabic-Indic "١" must never pass for a version.
 */
const CONTRACT_VERSION_RE = /^[1-9][0-9]*$/;

/**
 * Validate a raw `contractVersions` value. Returns `undefined` when the manifest does not declare
 * it, a copy of the list (order kept) when it is well formed, and throws otherwise: an empty
 * list, a non-array, a non-canonical entry, or a duplicate.
 */
export function parseContractVersions(value: unknown): readonly string[] | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value) || value.length === 0) {
    throw new Error("extension manifest contractVersions must be a non-empty array of strings");
  }
  const seen = new Set<string>();
  for (const entry of value as unknown[]) {
    if (typeof entry !== "string" || !CONTRACT_VERSION_RE.test(entry)) {
      throw new Error(
        "extension manifest contractVersions entries must be canonical positive integers (no leading zero)",
      );
    }
    if (seen.has(entry)) {
      throw new Error(`extension manifest contractVersions has duplicate entry: ${entry}`);
    }
    seen.add(entry);
  }
  return [...seen];
}
