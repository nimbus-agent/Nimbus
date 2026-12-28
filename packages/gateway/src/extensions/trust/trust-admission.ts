/**
 * What the trust store may admit: the authority a statement carries for the document it arrived in,
 * and a registry's per-source cap on publisher-signed rows. Reads only; the store writes.
 */

import type { Database } from "bun:sqlite";
import {
  publisherKeyFingerprint,
  type StatementSignerRole,
  type TrustStatement,
  verifyTrustStatement,
} from "@nimbus-dev/registry-format";
export type StatementSource =
  | { kind: "feed" | "snapshot"; nimbusRootKey: string }
  | {
      kind: "registry";
      name: string;
      rootKey: string;
      rootFingerprint: string;
      /** publisherId → base64 keys this registry's signed index lists; gates publisher-signed admission. */
      listedPublisherKeys: ReadonlyMap<string, ReadonlySet<string>>;
    };

export const MAX_STORED_STATEMENTS_PER_SOURCE = 1000;

export function sourceColumn(source: StatementSource): string {
  return source.kind === "registry" ? `registry:${source.name}` : source.kind;
}

export function authorityOf(
  s: TrustStatement,
  source: StatementSource,
): StatementSignerRole | null {
  return source.kind === "registry"
    ? verifyTrustStatement(s, { registryRootKey: source.rootKey })
    : verifyTrustStatement(s, { nimbusRootKey: source.nimbusRootKey });
}

/** The keys a publisher-signed statement concerns: the signer, and for a rotation its new key too. */
function concernedKeys(s: TrustStatement): string[] {
  return s.kind === "key.rotate" ? [s.fromKey, s.toKey] : [s.signerKey];
}

function publisherAdmitted(
  db: Database,
  s: TrustStatement,
  source: Extract<StatementSource, { kind: "registry" }>,
): boolean {
  const listed = source.listedPublisherKeys.get(s.publisherId);
  return concernedKeys(s).some(
    (k) =>
      listed?.has(k) === true ||
      db
        .query("SELECT 1 FROM extension WHERE publisher_key_fingerprint = ? LIMIT 1")
        .get(publisherKeyFingerprint(k)) !== null,
  );
}

/**
 * Whether a statement from a REGISTRY is over its cap: a publisher-signed statement the index does
 * not tie to a listed or installed key, or one past the per-source limit. Nothing else is capped.
 */
export function cappedAtRegistry(
  db: Database,
  s: TrustStatement,
  role: StatementSignerRole,
  source: StatementSource,
  storedPublisher: number,
): boolean {
  if (source.kind !== "registry" || role !== "publisher") return false;
  return !publisherAdmitted(db, s, source) || storedPublisher >= MAX_STORED_STATEMENTS_PER_SOURCE;
}
