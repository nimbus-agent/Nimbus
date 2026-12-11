/**
 * Marks an IPC result that carries a secret (a stored value, a one-time pairing code). It changes
 * nothing at runtime; the drift guard (`scripts/structure-audit/secret-ipc-drift.test.ts`) finds
 * these calls and requires the method that returns one to be in `SECRET_IPC_METHODS`, so the
 * gateway refuses it on an unproven connection (I62). A params scan alone cannot see a secret
 * that travels in the result.
 */
export function secretResult<T>(value: T): T {
  return value;
}
