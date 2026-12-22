/** How many publisher statements a registry, and one publisher, may carry. */

/** At most this many statements in one index (the gateway stores at most 1000 per source). */
export const MAX_REGISTRY_STATEMENTS = 1000;
/** At most this many admitted rotations per publisher, so one publisher cannot fill the index. */
export const MAX_ROTATIONS_PER_PUBLISHER = 20;
/** At most this many admitted statements of any kind per publisher, across the index. */
export const MAX_STATEMENTS_PER_PUBLISHER = 50;
