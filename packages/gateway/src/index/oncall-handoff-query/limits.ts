/** The windows and caps of an on-call handoff. */

/**
 * The on-call handoff brief (Phase 17): what happened during a shift and what the next person inherits,
 * answered from the LOCAL INDEX ONLY. Pure over the database: reads only, no network, no connector, no
 * model, no clock of its own (`nowMs` is a parameter).
 *
 * Sources: PagerDuty incidents and Jira Service Management Operations alerts (the item rows and their
 * `item_history` state changes, V94), `oncall_shift` rows (who is on call), `deployment_items`, and the
 * `work_snapshot` of the owner's assigned work. Every section that cannot be answered says so in `gaps`:
 * an empty list is never printed as "nothing happened" unless the substrate to see it exists.
 */

export const HANDOFF_DEFAULT_WINDOW_MS = 12 * 3_600_000;
export const HANDOFF_MAX_SHIFT_WINDOW_MS = 7 * 86_400_000;
export const HANDOFF_MAX_WINDOW_MS = 31 * 86_400_000;
export const HANDOFF_LIST_CAP = 50;
export const HANDOFF_DUE_HORIZON_MS = 24 * 3_600_000;
export const HANDOFF_SHIFT_CAP = 10;
export const HANDOFF_KNOWN_CAP = 20;
export const FLAP_MIN_STATUS_CHANGES = 2;
