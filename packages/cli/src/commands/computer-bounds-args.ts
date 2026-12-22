/**
 * The two session bounds both `nimbus computer` lanes take, `--max-actions` and `--timeout`. Each
 * lane passes its own usage line, printed under the refusal.
 */

function positiveInteger(raw: string, refusal: string): number {
  const n = Number.parseInt(raw, 10);
  if (!Number.isFinite(n) || n <= 0) throw new Error(refusal);
  return n;
}

export function parseMaxActions(raw: string, usage: string): number {
  return positiveInteger(raw, `--max-actions must be a positive integer\n${usage}`);
}

/** `--timeout` is typed in seconds and sent in milliseconds. */
export function parseTimeoutMs(raw: string, usage: string): number {
  return positiveInteger(raw, `--timeout must be a positive integer (seconds)\n${usage}`) * 1000;
}
