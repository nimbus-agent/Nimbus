/** A thrown value as the text `nimbus init` reports. */

export function errorMessage(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}
