/** A share between 0 and 1 as "42%". */
export function wholePercent(share: number): string {
  return `${String(Math.round(share * 100))}%`;
}
