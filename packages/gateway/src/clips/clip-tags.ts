/** The tags a stored clip has, from its metadata JSON; anything unreadable is no tags. */
export function storedClipTags(metadata: string | null | undefined): string[] {
  try {
    const parsed: unknown = JSON.parse(metadata ?? "null");
    const tags =
      parsed !== null && typeof parsed === "object" ? (parsed as { tags?: unknown }).tags : [];
    return Array.isArray(tags) ? tags.filter((t): t is string => typeof t === "string") : [];
  } catch {
    return [];
  }
}
