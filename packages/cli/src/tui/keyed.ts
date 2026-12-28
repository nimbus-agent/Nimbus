/** For rows and spans that have no identity but their place, in a list that is drawn whole. */
export function keyed<T>(items: readonly T[]): { readonly key: string; readonly value: T }[] {
  return items.map((value, at) => ({ key: String(at), value }));
}
