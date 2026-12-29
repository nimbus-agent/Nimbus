/** `n` parameter marks for an `IN (…)` list: "?, ?, ?". */
export function sqlPlaceholders(n: number): string {
  return Array.from({ length: n }, () => "?").join(", ");
}
