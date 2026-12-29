/** What a brief could not look at, and what a person can do about it. */
export function gapNote<C extends string>(
  category: C,
  detail: string,
  remediation?: string,
): { category: C; detail: string; remediation?: string } {
  return remediation === undefined ? { category, detail } : { category, detail, remediation };
}
