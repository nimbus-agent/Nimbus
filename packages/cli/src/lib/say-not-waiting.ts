/** An answer by id that nobody waits for (too late, or a wrong id): says so and fails the command. */
export function sayNotWaiting(requestId: string): void {
  process.stderr.write(`No request ${requestId} is waiting (already answered, or timed out).\n`);
  process.exitCode = 1;
}
