/** Tags are the customer's own text: the value of the first of these keys is the only one ever stored. */
const SERVICE_TAGS = ["service", "app", "application", "app.kubernetes.io/name"];
const SERVICE_TAG_MAX = 128;

/** The service a cloud resource's tags name, or null. */
export function serviceTagOf(entries: readonly (readonly [string, unknown])[]): string | null {
  for (const key of SERVICE_TAGS) {
    const value = entries.find(([k]) => k.toLowerCase() === key)?.[1];
    if (typeof value === "string" && value !== "") return value.slice(0, SERVICE_TAG_MAX);
  }
  return null;
}
