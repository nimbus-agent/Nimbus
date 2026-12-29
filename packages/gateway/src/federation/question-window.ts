/**
 * How long a gateway waits for a colleague's gateway, and how long it asks its own person on a
 * colleague's behalf.
 *
 * A program answers at once; a person takes minutes. The asking gateway therefore names a limit for
 * each kind of request ({@link PROGRAM_ANSWER_MS} and the ones below it) and sends it along as `waitMs`.
 * The colleague's gateway ends its own question early enough for a yes to be carried out and to travel
 * back within that time: a yes that arrives when nobody waits any more would only surprise people.
 */

/** Nobody is asked at the other end: a list of names, an audit export, a policy, a delivered share. */
export const PROGRAM_ANSWER_MS = 5_000;

/** A person at the other end reads the request and decides: a query, or the use of a shared tool. */
export const PERSON_ANSWER_MS = 10 * 60_000;

/** A person decides, and then a test command runs that may take up to 30 minutes (its configured cap). */
export const PREFLIGHT_ANSWER_MS = 40 * 60_000;

/**
 * The longest an owner waits for a delegate before being asked themselves. Short on purpose: the
 * owner is the one who can always answer.
 */
export const DELEGATE_WINDOW_MAX_MS = 120_000;

/** What an answer needs to travel back once it is there. */
export const WAY_BACK_MS = 5_000;

/** What a shared tool may still need to run after the yes. */
export const TOOL_RUN_MS = 60_000;

/** No request waits longer than this, so a longer `waitMs` is not one. */
const LONGEST_WAIT_MS = 24 * 60 * 60_000;

/**
 * How long this gateway asks its own person: its own window, or less when the asker does not wait
 * that long. `askerWaitMs` is what the colleague's request says, so it is not trusted: anything but a
 * whole number from 1 ms to one day counts as absent (an older gateway sends nothing), and it can only
 * shorten the window. `workMs` is what a yes still needs: the way back, and whatever runs before that.
 * Zero means there is no time left to ask.
 */
export function questionWindowMs(ownMs: number, askerWaitMs: unknown, workMs: number): number {
  const waits =
    typeof askerWaitMs === "number" &&
    Number.isInteger(askerWaitMs) &&
    askerWaitMs >= 1 &&
    askerWaitMs <= LONGEST_WAIT_MS;
  return waits ? Math.max(0, Math.min(ownMs, askerWaitMs - workMs)) : ownMs;
}
