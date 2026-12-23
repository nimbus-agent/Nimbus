// packages/gateway/src/egress/sync-egress.ts

import type { Database } from "bun:sqlite";
import { getUserMcpConnector, USER_MCP_SERVICE_ID_PATTERN } from "../connectors/user-mcp-store.ts";
import { appendEgressEntry } from "./egress-ledger.ts";
import { redactEgressSummary } from "./egress-record.ts";

/**
 * Syncables registered on the SAME `SyncScheduler` as every cloud connector that make NO outbound
 * network request at all — they index local machine state (the filesystem, git blame, a local
 * OpenAPI spec file, a local Obsidian vault) and never call `fetch`.
 * `sync/scheduler.ts`'s `appendSyncEgress` fires unconditionally for every registered syncable's
 * run, so without this exclusion a machine with ZERO cloud connectors configured would still see a
 * `sync` egress row every ~10 minutes per local indexer — hundreds of fabricated
 * "outbound egress" events a day on a genuinely local-first install. That is the same honesty
 * failure I29 exists to prevent, pointed the other way: over-claiming egress that provably never
 * left the machine, instead of under-claiming egress that did.
 *
 * Mirrors the `NULL_EGRESS_SINK` precedent (`egress-ledger.ts`): a syncable that performs a LOCAL
 * mutation, not egress, must not be ledgered as egress. Frozen and exported so a rename of one of
 * these `serviceId`s, or a future fifth local-only indexer, is a deliberate edit here — pinned by
 * `sync-egress.test.ts`, which asserts both this exact set AND that each real syncable's
 * `serviceId` constant is a member — rather than a silent resumption of the over-count.
 *
 * Service ids, not `Syncable` references: `recordSyncEgress` only ever sees the `destination`
 * string a caller already resolved (`job.serviceId` from the scheduler, a `FetchableService` from
 * `targetedFetch` — never a member of this set, since none of the four local indexers are
 * fetch-host-boundary services), so a string-keyed set is the natural check at this chokepoint.
 */
export const LOCAL_ONLY_SYNC_SERVICES: ReadonlySet<string> = new Set([
  "filesystem", // connectors/filesystem-v2-sync.ts
  "blame", // connectors/blame-index-sync.ts (git blame)
  "openapi", // connectors/openapi-indexer-sync.ts (a local API-spec FILE, not an HTTP call)
  "obsidian", // connectors/obsidian-sync.ts (a local vault)
  "trivy", // connectors/trivy/trivy-syncable.ts (an offline scan; a DB download is its own `trivy.db.download` row)
]);

/**
 * Whether `destination` is a REGISTERED user MCP server (a `user_mcp_connector` row names it),
 * DERIVED here from the index rather than told by a caller — the same in-appender shape as the
 * `LOCAL_ONLY_SYNC_SERVICES` check below.
 *
 * Why such a destination appends nothing: the scheduler's user-MCP "sync" (`connectors/user-mcp-sync.ts`)
 * makes no connector request of its own — it only ensures the server process is running — so a
 * `sync.run` row for it would describe a connector sync that never happened and inflate
 * `nimbus prove`. STATED BOUND: a user MCP server's OWN network traffic (its `--net` hosts) is
 * NOT ledgered by Nimbus at all; it leaves through the sandbox's network grant the owner approved
 * at registration. What IS ledgered is every `mcp_*` ACTION dispatch, at the executor
 * chokepoint (`engine/executor.ts`), like any other gated connector action.
 *
 * The pattern test runs first so a first-party destination never touches `user_mcp_connector`.
 */
function isRegisteredUserMcpService(db: Database, destination: string): boolean {
  return (
    USER_MCP_SERVICE_ID_PATTERN.test(destination) && getUserMcpConnector(db, destination) !== null
  );
}

/**
 * The sole append site for `sync` egress rows (I29, D22(b)) — shared by SIX of that class's
 * appenders: `sync/scheduler.ts`'s per-RUN `appendSyncEgress` (one row before `connector.sync(...)`
 * in `runJob`), `sync/targeted-fetch.ts`'s per-CALL `appendEgress` (one row before `fetchOne`),
 * `multimodal/cloud-url-resolver.ts`'s `resolveCloudByteUrl` (one row before the CREDENTIALED
 * round-trip that asks Google Photos or OneDrive where an artifact's bytes live — `method` is
 * `media.resolveByteUrl`; the Google Drive arm constructs its URL with no round-trip at all and
 * appends nothing there), `multimodal/cloud-bytes.ts`'s `fetchCloudBytes` (one row per FETCH
 * ATTEMPT, `method` `media.fetchBytes`, before each cloud byte-fetch of a Drive/Photos/OneDrive
 * artifact — a retried request appends again, since a retry really does dispatch a fresh outbound
 * request), and `ipc/connector-rpc-handlers/auth-verify.ts`'s `verifyBeforeStoreWithScopes` (one row,
 * `method='connector.credentialProbe'`, destination = the service id, before the pre-store
 * credential probe that `nimbus connector auth` — and local-auth adoption — sends to
 * github/gitlab/bitbucket/jira/jenkins; a service with no probe makes no request and appends
 * nothing), and the supply-chain sync's evidence step (`platform/assemble/supply-chain-boot.ts`,
 * `method='supply_chain.evidence'`, destination `npm_registry` or `pypi`: one row per registry per
 * run, before the first package name goes to it). The cloud-bytes pair is the reason a single Photos/OneDrive candidate produces TWO
 * rows: it makes two real outbound requests, and one row covering both would have meant a
 * candidate that failed at RESOLVE left no row at all for a request that had already gone out.
 * `packages/gateway/src/platform/assemble.ts` (through its `platform/assemble/` helpers) is the
 * only production caller of the first two seams; it injects a thin closure around this function
 * into `new SyncScheduler(...)` and into `TargetedFetchDeps`. That targeted-fetch closure is built
 * ONCE (`http-sidecar-boot.ts`'s `buildTargetedFetchItem`) and serves BOTH entry points —
 * `POST /v1/items/fetch`, whose row `sourceId` is the verified clipper label, and the owner-only
 * `items.fetch` IPC method, whose `sourceId` is `ipc:<kind>` (a prefix no clipper label may take,
 * `clips/clip-token-store.ts`'s `assertClipLabelAllowed`). The next two seams are wired together by
 * `multimodal/build-media-pass-deps.ts`'s `buildCloudBytesDeps`, whose single
 * `MediaCloudDeps.appendEgress` closure reaches both (`media-pass.ts` hands it to the resolver and
 * to the byte fetch alike). The sixth is a closure the supply-chain boot injects. The fifth is called directly from `verifyBeforeStoreWithScopes` (or its
 * injected `appendProbeEgress` test seam). None of the six callers imports the raw
 * `appendEgressEntry` (D22(b) confines that identifier to this directory).
 *
 * `per-run` is the honest coverage granularity for the `sync` class as a whole (see the `sync`
 * paragraph on `THIS_BINARY_COVERAGE` in `egress-coverage.ts`): a scheduled sync is a paginated run
 * that can make many upstream calls and appends exactly ONE row for the whole run, a targeted
 * fetch appends one row for its one call, each cloud resolve/byte-fetch appends one row per
 * request, and the credential probe appends one row per probe — the weakest of the six shapes is
 * what the coverage vector must claim, and `per-run` is that shape.
 *
 * A `destination` in `LOCAL_ONLY_SYNC_SERVICES`, or one that is a registered user MCP server
 * (`isRegisteredUserMcpService`), is a no-op — deliberately, and checked HERE rather
 * than at any call site, so all six appenders (and any future one) enforce the rule identically
 * instead of each needing its own copy of the exclusion list. Returns `undefined` in that case too,
 * so a caller cannot distinguish "skipped" from "appended" and is never tempted to branch on it.
 *
 * Called BEFORE the outbound call by all six callers; throwing here aborts the caller's
 * run/fetch before any connector call is made — fail-closed, no row means no dispatch. Returns
 * `undefined`, never `void`: the callers' own seam types (`sync/targeted-fetch.ts`'s `appendEgress`
 * especially) are typed to return `undefined` so that an `async` implementation assigned there is a
 * compile error — see that file's doc comment for why an async append would break the fail-closed
 * property. Matching that return type here, rather than `void`, keeps this function assignable to
 * any of the six seams without a wrapping arrow function hiding an accidental async leak.
 */
export function recordSyncEgress(
  db: Database,
  args: {
    readonly destination: string;
    readonly method: string;
    readonly now: number;
    /**
     * The label of the client that ASKED for this outbound call, when one did.
     *
     * Absent for the scheduler, which runs on its own timer — so `sourceId: null`
     * on a `sync` row means "not caller-initiated" rather than "unknown", and a
     * reader can separate a fetch someone asked for from a background sync
     * nobody did without inferring it from `method`.
     *
     * Server-derived at every call site (the verified token label), never taken
     * from a request body: a caller-supplied label would let one client file its
     * egress under another's name.
     */
    readonly sourceId?: string | undefined;
    /**
     * The size of the artifact this request is FOR, as recorded in the index at sync time.
     *
     * NOT a measurement of this request, and deliberately not named as one. Every caller of this
     * function appends BEFORE the outbound call (that is the fail-closed property I29 rests on),
     * so at append time the number of bytes that will actually cross does not exist yet, and the
     * `content-length` header has not been seen either. Recording a real transferred count would
     * mean either a second row per fetch or an UPDATE to an append-only, BLAKE3-chained table
     * whose sole sanctioned mutation is HITL-gated `egress.prune` — neither is worth it.
     *
     * So this is an EXPECTATION, and it can differ from the transfer in both directions:
     * a rendition fetch (`prefer_renditions`) transfers a downsized copy while this stays the
     * ORIGINAL's indexed size, and stale provider metadata can under- or overstate it. Read it as
     * "how big this artifact was believed to be when the request went out" — which is the
     * question a reader auditing a byte-fetch window actually has, and which the row could not
     * answer at all before (it carried only `{"method":"media.fetchBytes"}`, so the ledger
     * recorded THAT a fetch happened and nothing about its size).
     *
     * Absent for the two seams where no artifact size is knowable or meaningful: a scheduled
     * `sync.run` covers a whole paginated run, and `media.resolveByteUrl` is a metadata
     * round-trip that transfers no artifact bytes at all.
     */
    readonly expectedBytes?: number | null | undefined;
  },
): { rowHash: string } | undefined {
  if (
    LOCAL_ONLY_SYNC_SERVICES.has(args.destination) ||
    isRegisteredUserMcpService(db, args.destination)
  ) {
    return undefined;
  }
  // Guarded rather than trusted: `expectedBytes` originates in provider metadata read at index
  // time, so a negative, fractional or NaN value is reachable without any bug here. A value that
  // cannot be a byte count is dropped rather than written — a nonsense number in a disclosure
  // field is worse than the field's absence, which at least reads as "not known".
  const expected =
    typeof args.expectedBytes === "number" &&
    Number.isFinite(args.expectedBytes) &&
    Number.isInteger(args.expectedBytes) &&
    args.expectedBytes >= 0
      ? args.expectedBytes
      : undefined;
  return appendEgressEntry(db, {
    timestamp: args.now,
    sourceType: "sync",
    // Empty collapses to null: an empty string would read as "attributed to a
    // client whose label is blank", a claim the gateway cannot support.
    sourceId: args.sourceId === undefined || args.sourceId === "" ? null : args.sourceId,
    destination: args.destination,
    method: args.method,
    // Conditional spread, so an absent expectation stays ABSENT rather than becoming a `0` that
    // would read as "a zero-byte artifact" — the same absent-is-not-zero rule `media-gate.ts`
    // applies to its frame counts.
    payloadSummary: redactEgressSummary({
      method: args.method,
      ...(expected === undefined ? {} : { expectedBytes: expected }),
    }),
    hitlStatus: "not_required",
    resultStatus: "authorized",
  });
}
