/**
 * An optional feature the gateway only registers when its `nimbus.toml` section exists
 * (`[identity]`, `[scim]`, `[chatops]`, `[tribal]`) answers a call to its namespace with JSON-RPC
 * "Method not found" (-32601) on an install that never configured it. That is not a failure of the
 * request, so the person is told what is missing instead of being shown a raw RPC error (P2-24).
 */

/** JSON-RPC "Method not found". */
const METHOD_NOT_FOUND = -32601;

export type OptionalFeature = {
  /** The IPC namespace, e.g. `identity` (the part of `identity.status` before the dot). */
  readonly namespace: string;
  /** Display name used in the message, e.g. `identity`. */
  readonly feature: string;
  /** The `nimbus.toml` table that enables it, without brackets. */
  readonly section: string;
};

/** True when `e` is a method-not-found for a method in `namespace`. Matches the code when the error carries one, the gateway's message otherwise. */
export function isNamespaceNotFound(e: unknown, namespace: string): boolean {
  if (!(e instanceof Error)) return false;
  const code = (e as { code?: unknown }).code;
  if (typeof code === "number" && code !== METHOD_NOT_FOUND) return false;
  return e.message.startsWith(`Method not found: ${namespace}.`);
}

export function notConfiguredMessage(f: OptionalFeature): string {
  // The gateway starts SCIM only inside its identity feature, so `[scim]` alone is not enough.
  if (f.section === "scim") {
    return "scim is not configured (it needs enabled = true under both [identity] and [scim] in nimbus.toml; restart the gateway after a change)";
  }
  return `${f.feature} is not configured (add [${f.section}] to nimbus.toml)`;
}

/** Re-throws `e`, as a plain not-configured error when it is this feature's method-not-found. */
export function rethrowAsNotConfigured(e: unknown, f: OptionalFeature): never {
  if (isNamespaceNotFound(e, f.namespace)) throw new Error(notConfiguredMessage(f));
  throw e;
}
