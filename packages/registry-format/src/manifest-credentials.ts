/**
 * Manifest parsing helpers shared by the sections of the extension manifest, and the `credentials`
 * section itself. Split out of `manifest.ts` (a file-size-capped module) unchanged.
 */
import { isExtensionBaselineEnvKey } from "./extension-env.ts";
import type { ExtensionCredentialDecls } from "./manifest.ts";

export const SYNC_NAME_RE = /^[a-z][a-z0-9_]{0,31}$/;
const CREDENTIAL_ENV_RE = /^[A-Z][A-Z0-9_]{0,63}$/;
/**
 * A credential env name is refused when it could change what the child RUNS rather than carry a
 * secret: the gateway's and the runtimes' own namespaces, the dynamic loaders' injection variables
 * (`LD_PRELOAD`, `DYLD_INSERT_LIBRARIES`, ...), Windows command resolution, and every baseline key
 * `extensionProcessEnv` copies, which a credential of that name would overwrite.
 */
const RESERVED_ENV_PREFIXES = ["NIMBUS_", "BUN_", "NODE_", "LD_", "DYLD_"] as const;
const RESERVED_ENV_NAMES: ReadonlySet<string> = new Set([
  "PATH",
  "HOME",
  "USERPROFILE",
  "TEMP",
  "TMP",
  "TMPDIR",
  "SYSTEMROOT",
  "COMSPEC",
  "PATHEXT",
]);

export function asPlainObject(value: unknown, what: string): Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw new Error(`extension manifest ${what} must be an object`);
  }
  return value as Record<string, unknown>;
}

export function rejectUnknownKeys(
  o: Record<string, unknown>,
  allowed: readonly string[],
  what: string,
) {
  for (const k of Object.keys(o)) {
    if (!allowed.includes(k)) {
      throw new Error(`extension manifest ${what} has unknown key: ${k}`);
    }
  }
}

/** `true` when `env` may not name an extension credential (see the reserved lists above). */
export function isReservedEnv(env: string): boolean {
  return (
    RESERVED_ENV_NAMES.has(env) ||
    isExtensionBaselineEnvKey(env) ||
    RESERVED_ENV_PREFIXES.some((p) => env.startsWith(p))
  );
}

export function parseCredentials(value: unknown): ExtensionCredentialDecls | undefined {
  if (value === undefined) return undefined;
  const o = asPlainObject(value, "credentials");
  const out: Record<string, { readonly env: string }> = {};
  const seenEnv = new Set<string>();
  for (const [name, entry] of Object.entries(o)) {
    if (!SYNC_NAME_RE.test(name)) {
      throw new Error(
        `extension manifest credentials name must match [a-z][a-z0-9_]{0,31}: ${name}`,
      );
    }
    const e = asPlainObject(entry, `credentials.${name}`);
    rejectUnknownKeys(e, ["env"], `credentials.${name}`);
    const env = e["env"];
    if (typeof env !== "string" || !CREDENTIAL_ENV_RE.test(env) || isReservedEnv(env)) {
      throw new Error(
        `extension manifest credentials.${name}.env must match [A-Z][A-Z0-9_]{0,63} and not be a reserved variable`,
      );
    }
    if (seenEnv.has(env)) {
      throw new Error(`extension manifest credentials has duplicate env var: ${env}`);
    }
    seenEnv.add(env);
    out[name] = { env };
  }
  return out;
}
