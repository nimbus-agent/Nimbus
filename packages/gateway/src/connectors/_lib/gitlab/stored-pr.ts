import { canonicalEpochMs, type PrFields } from "../../pr-meta.ts";

/**
 * The PR fields a GitLab `pr` row already holds, read back from its stored metadata. A write that
 * knows only part of a merge request (an event, or a list payload) carries these forward rather than
 * erasing them. Moved out of `events.ts`, which is at its size baseline, so the review pass can share it.
 */
export function storedPrFields(stored: Record<string, unknown> | null): PrFields {
  if (stored === null) {
    return {};
  }
  const st = stored["state"];
  const state =
    st === "open" || st === "merged" || st === "closed" || st === "unknown" ? st : undefined;
  const raw = stored["state_raw"];
  const branch = stored["branch"];
  return {
    state,
    stateRaw: typeof raw === "string" ? raw : undefined,
    openedAtMs: canonicalEpochMs(stored["opened_at_ms"]),
    mergedAtMs: canonicalEpochMs(stored["merged_at"]),
    branch: typeof branch === "string" ? branch : undefined,
  };
}
