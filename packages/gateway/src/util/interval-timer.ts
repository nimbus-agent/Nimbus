/** A repeating timer that tests can replace. */
export function startIntervalTimer(fn: () => void, ms: number): { readonly clear: () => void } {
  const t = setInterval(fn, ms);
  return { clear: () => clearInterval(t) };
}
