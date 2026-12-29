/** Lower case, one trailing dot dropped: the form in which two spellings of a host are compared. */
export function normalizeHost(host: string): string {
  const lower = host.toLowerCase();
  return lower.endsWith(".") ? lower.slice(0, -1) : lower;
}
