/**
 * Publisher-signed key statements in a registry index (marketplace trust layer, spec § 6.3, § 6.10).
 * A publisher rotates (`key.rotate`, signed by the old key) or revokes (`key.revoke`, signed by the
 * revoked key) and the statement rides a publish into the signed index. This module is THE rule for
 * which such statements a registry admits, and for which key a publisher may publish with next;
 * the CLI's `publish` and `registry maintain add` and the registry action's `check` and `sign` all
 * call it, so they cannot disagree (the `validatePublish` pattern).
 *
 * Only publisher authority is considered here: no root key is passed to `verifyTrustStatement`, so a
 * root-signed statement (a registry maintainer's revocation, PR 4) confers nothing in this module and
 * is carried verbatim. Admission is order-independent — the result depends on the set of candidates
 * and the index, never on statement-id order:
 *
 * (a) reach: the keys the index binds to the publisher, closed under every rotation (admitted or
 *     candidate) — a statement signed by a key outside it is refused, so a stranger's key cannot
 *     plant statements under someone else's publisher id;
 * (b) revocations: admitted first, so (c) sees every revocation of the batch;
 * (c) rotations: a fixed point from the bound keys over admitted rotations; a rotation from a
 *     revoked key is refused (R3), and two rotations from one key to different keys are a fork
 *     (both refused inside one batch; the newcomer refused against an admitted one).
 *
 * Statements already in the index are never removed.
 */
import { codeUnitCompare } from "./code-unit-compare.ts";
import type { RegistryExtensionEntry } from "./index-format.ts";
import {
  admitForPublisher,
  type Budget,
  type Parsed,
  type Skip,
} from "./publisher-statements/admission-rounds.ts";
import {
  boundKeys,
  indexedPublisherStatements,
  type StatementIndex,
  stateOf,
} from "./publisher-statements/key-graph.ts";
import { MAX_REGISTRY_STATEMENTS } from "./publisher-statements/limits.ts";
import { readStatementList } from "./trust-feed.ts";
import {
  parseTrustStatement,
  type TrustStatement,
  trustStatementId,
  verifyTrustStatement,
} from "./trust-statement.ts";

export {
  currentPublisherKeys,
  isPublisherKeyRevoked,
  type PublisherKeyStanding,
  publisherKeyStanding,
  type StatementIndex,
} from "./publisher-statements/key-graph.ts";
export {
  MAX_REGISTRY_STATEMENTS,
  MAX_ROTATIONS_PER_PUBLISHER,
  MAX_STATEMENTS_PER_PUBLISHER,
} from "./publisher-statements/limits.ts";

/**
 * The publisher an index entry binds after a version signed by `signer` is added: unchanged for the
 * same key; the new key after a rotation (the validator accepted it as the publisher's current key).
 * Versions signed by an earlier key stay listed but no longer verify against the entry's key.
 */
export function publisherAfterPublish(
  existing: RegistryExtensionEntry | undefined,
  signer: { id: string; key: string },
): RegistryExtensionEntry["publisher"] {
  return existing?.publisher.key === signer.key ? existing.publisher : signer;
}

export interface StatementAdmission<T extends StatementIndex> {
  /**
   * `index` with every admitted statement appended to `statements` (the SAME object when nothing
   * was admitted, so an index without statements gains no empty field). Its signature (if any) is
   * stale once anything was admitted.
   */
  index: T;
  /** The statements this call admitted (not the ones already in the index). */
  admitted: TrustStatement[];
  skipped: Array<{ id: string | undefined; reason: string }>;
}

/**
 * Who admits: a registry (the default — a publisher's bound keys are its index entries' keys, at
 * most `MAX_REGISTRY_STATEMENTS` statements) or another document that supplies them, e.g. the Nimbus
 * trust feed, whose bound keys are the publisher's Nimbus-verified keys.
 */
export interface AdmissionOptions {
  /** The keys (base64) bound to `publisherId`; default: the index's entries for it. */
  readonly boundKeys?: (publisherId: string) => ReadonlySet<string>;
  /** The document's statement cap; default `MAX_REGISTRY_STATEMENTS`. */
  readonly maxStatements?: number;
  /** How messages name the document; default `"this index"`. */
  readonly where?: string;
  /** Why a publisher with no bound key is refused; default: it has no extension in the index. */
  readonly unbound?: (publisherId: string) => string;
}

/** `AdmissionOptions` with every default resolved against `index`. */
interface Admitter {
  bound: (publisherId: string) => ReadonlySet<string>;
  cap: number;
  where: string;
  unbound: (publisherId: string) => string;
}

function admitterOf(index: StatementIndex, opts: AdmissionOptions): Admitter {
  return {
    bound: opts.boundKeys ?? ((publisherId) => boundKeys(index, publisherId)),
    cap: opts.maxStatements ?? MAX_REGISTRY_STATEMENTS,
    where: opts.where ?? "this index",
    unbound:
      opts.unbound ?? ((publisherId) => `publisher ${publisherId} has no extension in this index`),
  };
}

/** Structural checks: parses, a publisher kind, signed by the key it concerns, a known publisher. */
function structural(at: Admitter, raw: unknown, skip: Skip): Parsed | undefined {
  let s: TrustStatement;
  try {
    s = parseTrustStatement(raw);
  } catch (e) {
    skip(undefined, `not a valid statement: ${(e as Error).message}`);
    return undefined;
  }
  const id = trustStatementId(s);
  if (s.kind !== "key.rotate" && s.kind !== "key.revoke") {
    skip(
      id,
      `${s.kind} is signed by a root key, not a publisher; a registry admits only key.rotate and key.revoke here`,
    );
    return undefined;
  }
  if (verifyTrustStatement(s, {}) !== "publisher") {
    skip(id, `${s.kind} is not signed by the key it concerns`);
    return undefined;
  }
  if (at.bound(s.publisherId).size === 0) {
    skip(id, at.unbound(s.publisherId));
    return undefined;
  }
  return { id, s };
}

/** Candidates that passed the structural checks, deduplicated, minus those already in the index. */
function newCandidates(
  at: Admitter,
  raws: readonly unknown[],
  existingIds: ReadonlySet<string>,
  skip: Skip,
): Parsed[] {
  const byId = new Map<string, Parsed>();
  for (const raw of raws) {
    const p = structural(at, raw, skip);
    if (p !== undefined && !existingIds.has(p.id)) byId.set(p.id, p);
  }
  return [...byId.values()].sort((a, b) => codeUnitCompare(a.id, b.id));
}

/**
 * Decide which of `candidates` (raw parsed JSON values, e.g. the contents of `statements/*.json`)
 * this registry admits, and return the index with them appended. Never throws on data. `opts` lets
 * another document (the trust feed) supply the bound keys, cap and wording; the rules are the same.
 */
export function admitPublisherStatements<T extends StatementIndex>(
  index: T,
  candidates: readonly unknown[],
  opts: AdmissionOptions = {},
): StatementAdmission<T> {
  const at = admitterOf(index, opts);
  const existingRaw: unknown[] = Array.isArray(index.statements) ? [...index.statements] : [];
  const indexed = indexedPublisherStatements(index);
  const existingIds = new Set(readStatementList(index.statements).statements.map(trustStatementId));
  const skippedAll: Array<{ id: string | undefined; reason: string }> = [];
  const skip: Skip = (id, reason) => {
    skippedAll.push({ id, reason });
  };
  const fresh = newCandidates(at, candidates, existingIds, skip);
  const total = { value: existingRaw.length };
  const admitted: Parsed[] = [];
  const publishers = [...new Set(fresh.map((p) => p.s.publisherId))].sort(codeUnitCompare);
  for (const publisherId of publishers) {
    const state = stateOf(index, publisherId, indexed, new Set(at.bound(publisherId)));
    const mine = fresh.filter((p) => p.s.publisherId === publisherId);
    const already = indexed.filter((x) => x.publisherId === publisherId).length;
    const budget: Budget = {
      total: total.value,
      publisher: already,
      cap: at.cap,
      where: at.where,
    };
    admitted.push(...admitForPublisher(publisherId, mine, state, budget, skip));
    total.value = budget.total;
  }
  return {
    index:
      admitted.length === 0
        ? index
        : { ...index, statements: [...existingRaw, ...admitted.map((p) => p.s)] },
    admitted: admitted.map((p) => p.s),
    skipped: skippedAll,
  };
}
