// The one table lookup of the refusal modules. A tool id comes from outside, so a table is asked only for its
// own entries, never for what its prototype holds (`constructor`, `toString`).

export function ownLookup<T>(table: Readonly<Record<string, T>>, key: string): T | undefined {
  return Object.hasOwn(table, key) ? table[key] : undefined;
}
