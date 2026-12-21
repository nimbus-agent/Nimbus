/**
 * V118 - the policy freeze flag on the anchor pin (Phase 12 Wave 5, `nimbus panic`).
 *
 * `policy_anchor_pin.frozen` is 1 when the owner ran `nimbus policy freeze` on this peer because the
 * pinned anchor may be in someone else's hands. While it is 1 the gate keeps enforcing the last valid
 * policy (across restarts: `rehydrate()` verifies the persisted copy against the still-pinned key) and
 * every policy ingestion path refuses an update, whatever key signed it. Re-pinning (`pinAnchorPubkey`,
 * so `nimbus policy trust`) writes 0. Deleting the pin is never the freeze: an empty pin boots ungoverned.
 *
 * Backfill: none; the default gives every existing pin 0. The `ALTER` is guarded by a column probe in the
 * step (`migrations/column-steps.ts`), so the step is re-runnable. Written ONLY by `policy/policy-store.ts`.
 */
export const POLICY_FREEZE_V118_DESCRIPTION = "policy anchor pin frozen flag (Phase 12 Wave 5)";

export const POLICY_FREEZE_V118_ALTER_SQL =
  "ALTER TABLE policy_anchor_pin ADD COLUMN frozen INTEGER NOT NULL DEFAULT 0 CHECK (frozen IN (0, 1))";
