import { noteSignInChanged, noteVaultKeyChanged } from "../connectors/sign-in-generation.ts";
import { isRecord } from "../util/json-object.ts";
import type { NimbusVault } from "../vault/nimbus-vault.ts";
import { CONTINUITY_TABLE, type ContinuityEntry } from "./continuity/continuity-table.ts";
import {
  extensionCredentialVaultKey,
  type ResolvedRunCredentials,
  serializeRunCredentials,
  sortedNames,
} from "./extension-credentials.ts";
import { deriveExtensionServiceId } from "./extension-service-id.ts";
import type { ExtensionRunGrantRow } from "./run-grant-store.ts";

/**
 * The owner's way to set a credential an approved extension declares (`nimbus extension credential
 * set`, CLI-only). The Vault key is NEVER caller-supplied: it is read from the run grant the owner
 * approved (`credentials_json`, V72), so a caller can only name a declared credential, never point a
 * value at an arbitrary key. Neither the value nor the key appears in the gate payload, the response,
 * the audit row (which records the gate payload) or any error message.
 */

/** The existing I2 frozen-set type `vault.set` — one owner prompt per set. */
export const CREDENTIAL_SET_ACTION_TYPE = "vault.set";

export type CredentialOwnerGate = (action: {
  type: string;
  payload: Record<string, unknown>;
}) => Promise<boolean>;

export type ExtensionCredentialErrorCode =
  | "ERR_EXTENSION_CREDENTIAL_BLANK"
  | "ERR_EXTENSION_CREDENTIAL_NO_GRANT"
  | "ERR_EXTENSION_CREDENTIAL_GRANT_INVALID"
  | "ERR_EXTENSION_CREDENTIAL_UNKNOWN"
  | "ERR_EXTENSION_CREDENTIAL_BINDING_LAPSED"
  | "ERR_EXTENSION_CREDENTIAL_NOT_APPROVED"
  | "ERR_EXTENSION_CREDENTIAL_CHANGED"
  | "ERR_EXTENSION_CREDENTIAL_WRITE_FAILED";

/** A refusal; the code leads the message so a CLI shows it. Never carries a value or a Vault key. */
export class ExtensionCredentialError extends Error {
  readonly code: ExtensionCredentialErrorCode;
  constructor(code: ExtensionCredentialErrorCode, message: string) {
    super(`${code}: ${message}`);
    this.name = "ExtensionCredentialError";
    this.code = code;
  }
}

/** Codes raised after the owner was asked — an internal-class error, like the run grant's. */
export const CREDENTIAL_POST_CONSENT_CODES: ReadonlySet<ExtensionCredentialErrorCode> = new Set([
  "ERR_EXTENSION_CREDENTIAL_NOT_APPROVED",
  "ERR_EXTENSION_CREDENTIAL_CHANGED",
  "ERR_EXTENSION_CREDENTIAL_WRITE_FAILED",
]);

export type CredentialReadDeps = {
  readonly vault: NimbusVault;
  readonly readGrant: (extensionId: string) => ExtensionRunGrantRow | null;
  /** The continuity bindings a legacy key may come from; default {@link CONTINUITY_TABLE}. */
  readonly continuityTable?: readonly ContinuityEntry[];
  /**
   * What the extension's run grant would carry if derived NOW (`currentRunCredentials` in
   * `approve-run.ts`): `undefined` when the installed package cannot be read or verified. Required,
   * so a caller that forgets it cannot skip the re-check a legacy key needs.
   */
  readonly liveCredentials: (
    extensionId: string,
  ) => { credentials: ResolvedRunCredentials; binding: ContinuityEntry | undefined } | undefined;
};

export type CredentialSetDeps = CredentialReadDeps & { readonly gate: CredentialOwnerGate };

const CREDENTIAL_NAME_RE = /^[a-z][a-z0-9_]{0,31}$/;

/**
 * Parses a grant's `credentials_json` defensively — it is DB data. `undefined` for any row that is
 * not exactly the shape `serializeRunCredentials` writes.
 */
export function parseRunCredentials(json: string): ResolvedRunCredentials | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(json);
  } catch {
    return undefined;
  }
  if (!isRecord(parsed)) return undefined;
  const out: Record<string, { env: string; vaultKey: string }> = Object.create(null);
  for (const [name, entry] of Object.entries(parsed)) {
    if (!CREDENTIAL_NAME_RE.test(name) || !isRecord(entry)) return undefined;
    const env = entry["env"];
    const vaultKey = entry["vaultKey"];
    if (typeof env !== "string" || env === "" || typeof vaultKey !== "string" || vaultKey === "") {
      return undefined;
    }
    out[name] = { env, vaultKey };
  }
  return out;
}

/**
 * The consent/audit payload: names the owner can read, and nothing secret. `reusesConnector` (the
 * legacy service id, never its Vault key) is present only when the credential is a bound
 * connector's existing one — the same field the run approval's prompt uses.
 */
export function credentialGatePayload(
  extensionId: string,
  name: string,
  reusesConnector?: string,
): Record<string, unknown> {
  return { extensionId, name, ...(reusesConnector === undefined ? {} : { reusesConnector }) };
}

type TrustedCredential = { readonly vaultKey: string; readonly reusesConnector?: string };

function grantInvalid(extensionId: string): ExtensionCredentialError {
  return new ExtensionCredentialError(
    "ERR_EXTENSION_CREDENTIAL_GRANT_INVALID",
    `${extensionId}'s run approval records unreadable credentials; approve it again`,
  );
}

/**
 * The stored key is DB data, so it is trusted only when it is one `resolveRunCredentials` could have
 * produced: the extension's own `ext.<serviceId>.<name>` key, or the legacy key a continuity entry
 * for THIS extension maps the name to. Anything else (a row pointing at, say, `github.pat`) refuses,
 * so neither method can write or probe an arbitrary Vault key.
 */
function trustCredential(
  row: ExtensionRunGrantRow,
  name: string,
  vaultKey: string,
  table: readonly ContinuityEntry[],
): TrustedCredential | undefined {
  if (vaultKey === extensionCredentialVaultKey(row.service_id, name)) return { vaultKey };
  for (const entry of table) {
    if (
      entry.extensionId === row.extension_id &&
      Object.hasOwn(entry.credentials, name) &&
      entry.credentials[name] === vaultKey
    ) {
      return { vaultKey, reusesConnector: entry.legacyServiceId };
    }
  }
  return undefined;
}

/** What the caller would have done with the key: set writes it, status reads it. */
type CredentialUse = "written" | "read";

/**
 * A legacy key is the binding's to give: trusted only while the installed package still binds to
 * that connector — its verified publisher key and root fingerprint, re-derived now exactly as the
 * spawn verifier does — and still resolves to the grant as approved. Otherwise no spawn would use
 * the key, so writing (or probing) it through this grant is refused before the owner is asked.
 */
function assertLegacyBindingHolds(
  deps: CredentialReadDeps,
  extensionId: string,
  row: ExtensionRunGrantRow,
  legacyServiceId: string,
  use: CredentialUse,
): void {
  const live = deps.liveCredentials(extensionId);
  const holds =
    live !== undefined &&
    serializeRunCredentials(live.credentials) === row.credentials_json &&
    live.binding?.legacyServiceId === legacyServiceId;
  if (!holds) {
    throw new ExtensionCredentialError(
      "ERR_EXTENSION_CREDENTIAL_BINDING_LAPSED",
      `${extensionId}'s run approval reuses the ${legacyServiceId} connector's credential, but the installed package no longer binds to it; nothing was ${use} — run \`nimbus extension approve ${extensionId}\` again`,
    );
  }
}

function grantCredentials(
  deps: CredentialReadDeps,
  extensionId: string,
  use: CredentialUse,
): ReadonlyMap<string, TrustedCredential> {
  const row = deps.readGrant(extensionId);
  if (row === null) {
    throw new ExtensionCredentialError(
      "ERR_EXTENSION_CREDENTIAL_NO_GRANT",
      `${extensionId} has no run approval; run \`nimbus extension approve ${extensionId}\` first`,
    );
  }
  const creds = parseRunCredentials(row.credentials_json);
  if (creds === undefined) throw grantInvalid(extensionId);
  const table = deps.continuityTable ?? CONTINUITY_TABLE;
  const out = new Map<string, TrustedCredential>();
  for (const name of sortedNames(creds)) {
    const vaultKey = creds[name]?.vaultKey;
    const trusted =
      vaultKey === undefined ? undefined : trustCredential(row, name, vaultKey, table);
    if (trusted === undefined) throw grantInvalid(extensionId);
    out.set(name, trusted);
  }
  const checked = new Set<string>();
  for (const { reusesConnector } of out.values()) {
    if (reusesConnector === undefined || checked.has(reusesConnector)) continue;
    assertLegacyBindingHolds(deps, extensionId, row, reusesConnector, use);
    checked.add(reusesConnector);
  }
  return out;
}

export async function setExtensionCredential(
  deps: CredentialSetDeps,
  input: { extensionId: string; name: string; value: string },
): Promise<{ name: string; set: true }> {
  const { extensionId, name, value } = input;
  if (value.trim() === "") {
    throw new ExtensionCredentialError(
      "ERR_EXTENSION_CREDENTIAL_BLANK",
      `the value for ${name} is blank`,
    );
  }
  const declared = grantCredentials(deps, extensionId, "written").get(name);
  if (declared === undefined) {
    throw new ExtensionCredentialError(
      "ERR_EXTENSION_CREDENTIAL_UNKNOWN",
      `${extensionId}'s run approval declares no credential named ${JSON.stringify(name)}`,
    );
  }
  const approved = await deps.gate({
    type: CREDENTIAL_SET_ACTION_TYPE,
    payload: credentialGatePayload(extensionId, name, declared.reusesConnector),
  });
  if (!approved) {
    throw new ExtensionCredentialError(
      "ERR_EXTENSION_CREDENTIAL_NOT_APPROVED",
      `setting ${name} for ${extensionId} was not approved; nothing was written`,
    );
  }
  // The grant may have been revoked or replaced while the prompt was open: write only to the key
  // the grant still names, which must be the one resolved before the owner was asked.
  let after: string | undefined;
  try {
    after = grantCredentials(deps, extensionId, "written").get(name)?.vaultKey;
  } catch {
    after = undefined;
  }
  const vaultKey = declared.vaultKey;
  if (after !== vaultKey) {
    throw new ExtensionCredentialError(
      "ERR_EXTENSION_CREDENTIAL_CHANGED",
      `${extensionId}'s run approval changed while approval was pending; nothing was written`,
    );
  }
  try {
    await deps.vault.set(vaultKey, value);
  } catch {
    // The Vault's own message may name the key; it is deliberately not forwarded.
    throw new ExtensionCredentialError(
      "ERR_EXTENSION_CREDENTIAL_WRITE_FAILED",
      `the Vault refused to store ${name} for ${extensionId}`,
    );
  }
  noteSignInChanged([deriveExtensionServiceId(extensionId)]);
  noteVaultKeyChanged(vaultKey);
  return { name, set: true };
}

export async function extensionCredentialStatus(
  deps: CredentialReadDeps,
  extensionId: string,
): Promise<{ credentials: Array<{ name: string; set: boolean }> }> {
  const credentials: Array<{ name: string; set: boolean }> = [];
  // Sequential on purpose: on Linux each Vault read spawns a `secret-tool` process.
  for (const [name, { vaultKey }] of grantCredentials(deps, extensionId, "read")) {
    const value = await deps.vault.get(vaultKey); // NOSONAR S9382: each read spawns secret-tool on Linux
    credentials.push({ name, set: value !== null && value.trim() !== "" });
  }
  return { credentials };
}
