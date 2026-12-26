import type { SyncContext } from "../../../sync/types.ts";
import { canonicalEpochMs, type PrFields } from "../../pr-meta.ts";
import { asRecord } from "../../unknown-record.ts";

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

/** A stored row's metadata; null when there is no row, or none that can be read. */
export function readStoredMetadata(
  ctx: SyncContext,
  itemId: string,
): Record<string, unknown> | null {
  const json = ctx.itemMetadata(itemId);
  if (json === null) {
    return null;
  }
  try {
    const parsed = JSON.parse(json) as unknown;
    return asRecord(parsed) ?? null;
  } catch {
    return null;
  }
}
