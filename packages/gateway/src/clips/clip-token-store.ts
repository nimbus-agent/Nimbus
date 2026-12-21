import { randomBytes } from "node:crypto";
import { tokenFingerprint } from "../ipc/http-auth.ts";
import { constantTimeStringEqual } from "../util/timing-safe-compare.ts";
import type { NimbusVault } from "../vault/nimbus-vault.ts";
import { type ApiScope, isApiScope, LEGACY_SCOPES } from "./api-scopes.ts";

/**
 * Vault key holding the paired-client token map.
 *
 * The name is HISTORICAL. This map started as web-clipper-only and now backs every bearer-authed
 * HTTP surface (clips, research briefs, and from PR 2 onward agents/resolve/fetch). It is NOT
 * renamed: the key is on VAULT_KEY_ALLOW_LIST, and every already-paired browser's token lives
 * under it — a rename would strand them all for a cosmetic gain.
 */
export const CLIP_TOKENS_VAULT_KEY = "http_api.web_clipper_tokens";

export type ApiTokenRecord = {
  readonly token: string;
  readonly scopes: readonly ApiScope[];
};

export type ApiTokenMap = Record<string, ApiTokenRecord>;

/**
 * Parses one stored entry, in either the legacy or the scoped form.
 *
 * Returns null for anything unrecognised, and the caller DROPS that label. Dropping is the
 * fail-closed choice: a malformed entry that defaulted to a grant would be a credential nobody
 * can see in `clip status` but that still opens doors.
 */
function parseEntry(v: unknown): ApiTokenRecord | null {
  // Legacy: a bare token string, written by every gateway before scopes existed.
  if (typeof v === "string") {
    return v === "" ? null : { token: v, scopes: LEGACY_SCOPES };
  }
  if (v === null || typeof v !== "object" || Array.isArray(v)) return null;
  const rec = v as { token?: unknown; scopes?: unknown };
  if (typeof rec.token !== "string" || rec.token === "") return null;
  if (!Array.isArray(rec.scopes)) return null;
  // Unknown scopes are DROPPED, not preserved. A record written by a newer binary may name a
  // scope this one cannot enforce; carrying it forward would let it read as granted. This drop is
  // PERSISTED: every mutator (addApiToken / setApiTokenScopes / revokeClipToken) round-trips
  // through loadApiTokens -> mutate -> saveApiTokens, so the filtered map is what gets written
  // back. An older binary that revokes an unrelated label silently downgrades every OTHER label's
  // vault entry to what it recognises. There is no merge-back of the dropped scope on write;
  // downgrade-then-restore-on-upgrade is not a supported path.
  return { token: rec.token, scopes: rec.scopes.filter(isApiScope) };
}

/**
 * A fresh, empty token map with NO prototype.
 *
 * A plain `{}` inherits `Object.prototype`, which owns an accessor property named `__proto__`.
 * Assigning `map["__proto__"] = rec` on such an object does not create an own property called
 * "__proto__" — it invokes that accessor's setter, which (for a non-object `rec`, or in general)
 * does NOT store the record retrievably under the label "__proto__": `addApiToken(vault,
 * "__proto__", …)` would report success while the token silently is not there on the next load
 * (or, worse, corrupts the map's own prototype). `Object.create(null)` has no such accessor in its
 * chain, so `map["__proto__"] = rec` becomes an ordinary own property, exactly like any other
 * label — round-tripping correctly through `Object.keys`/`Object.entries`/`in`/JSON.stringify.
 */
function emptyTokenMap(): ApiTokenMap {
  return Object.create(null) as ApiTokenMap;
}

export async function loadApiTokens(vault: NimbusVault): Promise<ApiTokenMap> {
  const raw = await vault.get(CLIP_TOKENS_VAULT_KEY);
  if (raw === null || raw === "") return emptyTokenMap();
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return emptyTokenMap();
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed))
    return emptyTokenMap();
  const out = emptyTokenMap();
  for (const [label, entry] of Object.entries(parsed as Record<string, unknown>)) {
    const rec = parseEntry(entry);
    if (rec !== null) out[label] = rec;
  }
  return out;
}

async function saveApiTokens(vault: NimbusVault, map: ApiTokenMap): Promise<void> {
  await vault.set(CLIP_TOKENS_VAULT_KEY, JSON.stringify(map));
}

/** The egress `source_id` prefix reserved for IPC callers (`items.fetch` writes `ipc:<kind>`). */
const RESERVED_IPC_LABEL_PREFIX = "ipc:";

/**
 * Refuses a clipper label that starts with `ipc:`. A targeted fetch writes the caller's label into
 * the `sync` egress row's `source_id`: the HTTP route the verified clipper label, the IPC method
 * `ipc:<kind>`. A clipper token minted as `ipc:cli` would make an HTTP-initiated fetch read as the
 * owner's CLI in the ledger, so the prefix stays unambiguous by never being mintable.
 */
export function assertClipLabelAllowed(label: string): void {
  if (label.startsWith(RESERVED_IPC_LABEL_PREFIX)) {
    throw new Error(
      `label must not start with "${RESERVED_IPC_LABEL_PREFIX}" — that prefix is reserved for IPC callers in the egress ledger`,
    );
  }
}

export async function addApiToken(
  vault: NimbusVault,
  label: string,
  token: string,
  scopes: readonly ApiScope[],
): Promise<void> {
  assertClipLabelAllowed(label);
  const map = await loadApiTokens(vault);
  map[label] = { token, scopes };
  await saveApiTokens(vault, map);
}

/** Rewrites one label's scopes, leaving its token value alone. False when the label is unknown. */
export async function setApiTokenScopes(
  vault: NimbusVault,
  label: string,
  scopes: readonly ApiScope[],
): Promise<boolean> {
  const map = await loadApiTokens(vault);
  const existing = map[label];
  if (existing === undefined) return false;
  map[label] = { token: existing.token, scopes };
  await saveApiTokens(vault, map);
  return true;
}

export async function revokeClipToken(vault: NimbusVault, label: string): Promise<number> {
  const map = await loadApiTokens(vault);
  if (label === "*") {
    const n = Object.keys(map).length;
    if (n === 0) return 0;
    await vault.delete(CLIP_TOKENS_VAULT_KEY);
    return n;
  }
  if (!(label in map)) return 0;
  delete map[label];
  await saveApiTokens(vault, map);
  return 1;
}

export async function listApiTokens(
  vault: NimbusVault,
): Promise<Array<{ label: string; fingerprint: string; scopes: readonly ApiScope[] }>> {
  const map = await loadApiTokens(vault);
  return Object.entries(map).map(([label, rec]) => ({
    label,
    fingerprint: tokenFingerprint(rec.token),
    scopes: rec.scopes,
  }));
}

export async function verifyApiToken(
  vault: NimbusVault,
  presented: string,
): Promise<{ label: string; scopes: readonly ApiScope[] } | null> {
  const map = await loadApiTokens(vault);
  // Constant-time across EVERY entry; never short-circuit or break (a break would leak token
  // count/presence via loop timing). The scope read happens only AFTER the loop, off the
  // recorded match, so it cannot reintroduce a data-dependent branch inside the compare.
  let matched: { label: string; scopes: readonly ApiScope[] } | null = null;
  for (const [label, rec] of Object.entries(map)) {
    if (constantTimeStringEqual(presented, rec.token)) {
      matched = { label, scopes: rec.scopes };
    }
  }
  return matched;
}

export function generateClipToken(): string {
  return randomBytes(32).toString("hex");
}
