/**
 * Derive, catch, degrade: the `fetchable` host predicate for an items resolve answer. Derived FRESH per
 * call (a revoked credential must stop advertising `fetchable` at once) and degraded to `undefined` when
 * the derivation rejects (a locked keychain must not fail the whole resolve). The rejection reason is
 * deliberately NOT logged: a Vault error message can embed a base URL, which is a secret.
 *
 * Shared by the HTTP route and the `items.resolve` IPC method so the two cannot drift.
 */
export async function fetchableOrUndefined(
  resolveFetchable: (() => Promise<(host: string) => boolean>) | undefined,
): Promise<((host: string) => boolean) | undefined> {
  if (resolveFetchable === undefined) return undefined;
  return await resolveFetchable().catch(() => undefined);
}
