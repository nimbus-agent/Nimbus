/** Small helpers the `nimbus init` steps share. */

export function errorMessage(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}
