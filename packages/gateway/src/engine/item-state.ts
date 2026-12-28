const STATE_MAX_CHARS = 40;

export function cleanContextText(text: string): string {
  return text.replaceAll(/\s+/g, " ").trim();
}

/**
 * An item's state in the source's own words. Nothing else of the metadata reaches the model. An issue or a pull request
 * whose state was never stored says so: left out, the model takes it for whatever the question asks about.
 */
export function itemState(
  type: string,
  metadata: Readonly<Record<string, unknown>> | undefined,
): { readonly state?: string } {
  // lane-census: scope=pr
  const inForge = metadata?.["state"];
  // lane-census: scope=issue service=jira,linear,wiz
  const stored = inForge ?? metadata?.["status"];
  const state = typeof stored === "string" ? cleanContextText(stored) : "";
  if (state === "" || state.length > STATE_MAX_CHARS) {
    return type === "issue" || type === "pr" ? { state: "unknown" } : {};
  }
  // lane-census: scope=pr service=github
  const draft = metadata?.["draft"] === true;
  return { state: state === "open" && draft ? "open (draft)" : state };
}
