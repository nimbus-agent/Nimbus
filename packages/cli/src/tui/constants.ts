export const MIN_HEIGHT_THRESHOLD = 20;

export const STATUS_POLL_INTERVAL_MS = 30_000;

export const QUERY_HISTORY_CAP = 100;

export const DOUBLE_CTRL_C_WINDOW_MS = 2_000;

/**
 * After a Ctrl+C that stopped something, further ones are ignored this long, and then until none
 * has come for {@link CTRL_C_QUIET_MS}: a held key repeats after 250 to 1000 ms, then every 30 ms.
 * The quiet time is far longer than a repeat, because a busy computer delivers the repeats with gaps.
 */
export const CTRL_C_IGNORE_MS = 1_100;

export const CTRL_C_QUIET_MS = 500;

/** How long an exit waits for the gateway to confirm a stop or an answer it was just sent. */
export const STOP_CONFIRM_WAIT_MS = 500;

export const CANCEL_HINT_DURATION_MS = 1_500;

export const RECONNECT_BACKOFF_MS = [2_000, 4_000, 8_000, 16_000, 30_000] as const;

/** A lone Esc is the key only when no further byte came: a key sequence can arrive in two parts. */
export const ESC_WAIT_MS = 50;

/**
 * A paste is given up after this long without bytes, so Ctrl+C is never lost. What comes after that
 * is still text until the end mark, or a Ctrl+C.
 */
export const PASTE_WAIT_MS = 2_000;

/** A key that approves counts only when the box has been on screen this long… */
export const APPROVE_AFTER_SHOWN_MS = 1_000;

/** …and no other key was pressed this recently. */
export const APPROVE_AFTER_KEY_MS = 500;

export const HEADER_WAIT_MS = 1_000;

export const WORKING_TICK_MS = 200;

/** The longest input box, in rows; a short terminal shows fewer. */
export const INPUT_MAX_ROWS = 6;

/** The longest command menu, in rows. */
export const MENU_MAX_ROWS = 8;

/**
 * How recently a watcher must have fired to count as "fired" in the status line.
 *
 * Deliberately much longer than {@link STATUS_POLL_INTERVAL_MS}: a fire is a discrete,
 * infrequent event, and `watcher.list` exposes only `last_fired_at` (a completed fire),
 * so a window equal to the poll interval would surface a fire for at most one refresh.
 */
export const WATCHER_RECENT_FIRE_WINDOW_MS = 15 * 60_000;
