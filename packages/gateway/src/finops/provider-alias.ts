// The canonical provider of a cost line: a vendor display name ("Amazon Web Services", "GCP")
// mapped to Nimbus's provider slug, so lines from FOCUS files and cost platforms land on the same
// provider and the view's overlap rule can see that they describe the same bill. Pure. A `Map`, so
// a name such as `constructor` never resolves through `Object.prototype`.

export type CloudProvider = "aws" | "azure" | "gcp";

const PROVIDER_ALIASES: ReadonlyMap<string, CloudProvider> = new Map([
  ["aws", "aws"],
  ["amazon web services", "aws"],
  ["amazon", "aws"],
  ["azure", "azure"],
  ["microsoft", "azure"],
  ["microsoft azure", "azure"],
  ["gcp", "gcp"],
  ["google", "gcp"],
  ["google cloud", "gcp"],
  ["google cloud platform", "gcp"],
]);

/** The cloud a known display name means, or `undefined` when the alias table does not list it. */
export function knownProvider(name: string): CloudProvider | undefined {
  return PROVIDER_ALIASES.get(name.trim().toLowerCase());
}

/** Lower-case alphanumeric runs joined by `-`, at most 64 characters. */
export function providerSlug(name: string): string {
  return name
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((part) => part !== "")
    .join("-")
    .slice(0, 64);
}

/** The provider slug for a vendor name: a known cloud, else its slug; `null` when it has none. */
export function canonicalProvider(name: string): string | null {
  const known = knownProvider(name);
  if (known !== undefined) return known;
  const slug = providerSlug(name.trim());
  return slug === "" ? null : slug;
}
