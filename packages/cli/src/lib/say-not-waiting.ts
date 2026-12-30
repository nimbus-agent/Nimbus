/** Why a request that was there no longer waits; the gateway does not say which of them it was. */
export const WHY_NOT_WAITING = "already answered, timed out, or whoever asked is gone";

/** An answer by id that nobody waits for (too late, or a wrong id): says so and fails the command. */
export function sayNotWaiting(requestId: string): void {
  process.stderr.write(`No request ${requestId} is waiting (${WHY_NOT_WAITING}).\n`);
  process.exitCode = 1;
}
