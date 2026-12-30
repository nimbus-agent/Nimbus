# Schema: team

Part of the [Local Database Schema Reference](../schema-reference.md).

## `federation_namespaces`

```sql
-- Federation (Phase 6 Slice 1): the consent-scoped federated query primitive. V33.
-- A namespace is a named, filtered slice of the local index a peer can query.
CREATE TABLE federation_namespaces (
    namespace_id TEXT PRIMARY KEY,
    name         TEXT NOT NULL UNIQUE,   -- e.g. "project:zurich"
    owner_self   INTEGER NOT NULL DEFAULT 1,
    created_at   INTEGER NOT NULL
);
```

## `federation_namespace_filters`

```sql
-- The declared filter set that bounds what a namespace exposes (query-gate compiles ONLY these).
CREATE TABLE federation_namespace_filters (
    namespace_id TEXT NOT NULL,
    filter_kind  TEXT NOT NULL,          -- CHECK IN ('service','type','tag')
    filter_value TEXT NOT NULL,
    PRIMARY KEY (namespace_id, filter_kind, filter_value)
);
```

## `federation_grants`

```sql
-- Per-peer RBAC grant on a namespace; revocation is live-checked on every inbound query.
CREATE TABLE federation_grants (
    namespace_id     TEXT NOT NULL,
    peer_id          TEXT NOT NULL,
    role             TEXT NOT NULL,       -- CHECK IN ('owner','editor','viewer')
    standing_consent INTEGER NOT NULL DEFAULT 0,
    granted_at       INTEGER NOT NULL,
    revoked_at       INTEGER              -- NULL = active; set on revoke
    , PRIMARY KEY (namespace_id, peer_id)
);
```

## `team_vault_entries`, `team_vault_grants`, `hitl_delegations`

```sql
-- Team Vault + multi-user/quorum HITL (Phase 6 Slice 2) — V35.
-- Metadata + RBAC only. Secret bytes live in the OS Vault under `teamvault.<entry>.<key>`,
-- NEVER in these tables. Quorum/delegation in-flight state is session-only. (I19, I20, I21.)
CREATE TABLE team_vault_entries (
    entry      TEXT PRIMARY KEY,
    service    TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    created_by TEXT NOT NULL
);
-- Per-(entry, peer, tool) "use" grant; revocation is live-checked on every team-credentialed invoke.
CREATE TABLE team_vault_grants (
    entry      TEXT NOT NULL,
    peer_id    TEXT NOT NULL,
    tool_id    TEXT NOT NULL,
    mode       TEXT NOT NULL CHECK(mode IN ('use')),
    granted_at INTEGER NOT NULL,
    revoked_at INTEGER,                 -- NULL = active; set on revoke
    PRIMARY KEY (entry, peer_id, tool_id)
);
CREATE INDEX idx_tv_grants_peer ON team_vault_grants(peer_id);
-- Delegated-HITL grants: a live, in-scope, identity-valid delegate may approve on the owner's behalf (I20).
CREATE TABLE hitl_delegations (
    delegation_id TEXT PRIMARY KEY,
    delegate_peer TEXT NOT NULL,
    scope_kind    TEXT NOT NULL CHECK(scope_kind IN ('action_type','service')),
    scope_value   TEXT NOT NULL,
    created_at    INTEGER NOT NULL,
    expires_at    INTEGER NOT NULL,
    revoked_at    INTEGER
);
CREATE INDEX idx_hitl_deleg_peer ON hitl_delegations(delegate_peer);
```

## `org_policy_state`, `policy_anchor_pin`

```sql
-- Signature-verified org policy + pinned trust anchor (Phase 6 — policy) — V36.
-- Singleton rows (id = 1). Enforcement reads the resolved `EnforcedPolicy`, never raw `toml` (I22).
CREATE TABLE org_policy_state (
    id         INTEGER PRIMARY KEY CHECK (id = 1),
    toml       TEXT NOT NULL,
    sig        TEXT NOT NULL,
    org        TEXT NOT NULL,
    version    INTEGER NOT NULL,
    issued_at  TEXT,
    fetched_at INTEGER NOT NULL,
    source     TEXT NOT NULL
);
CREATE TABLE policy_anchor_pin (
    id        INTEGER PRIMARY KEY CHECK (id = 1),
    pubkey    TEXT NOT NULL,
    pinned_at INTEGER NOT NULL,
    source    TEXT NOT NULL
);
```

## `gdpr_purge_job`, `gdpr_purge_request`

```sql
-- GDPR purge ledger (Phase 6 — federation right-to-erasure) — V37.
-- A purge job fans a delete request out to each peer; per-peer rows track retry + completion.
CREATE TABLE gdpr_purge_job (
    job_id         TEXT PRIMARY KEY,
    external_id    TEXT NOT NULL,
    opened_at      INTEGER NOT NULL,
    closed_at      INTEGER,
    completion_sig TEXT
);
CREATE TABLE gdpr_purge_request (
    job_id          TEXT NOT NULL,
    peer_id         TEXT NOT NULL,
    status          TEXT NOT NULL,
    attempts        INTEGER NOT NULL DEFAULT 0,
    last_attempt_ms INTEGER,
    deletion_record TEXT,
    PRIMARY KEY (job_id, peer_id)
);
CREATE INDEX idx_gdpr_request_pending ON gdpr_purge_request(status);
```

## `federation_known_namespaces`

```sql
-- Asker-side known-namespaces cache (Phase 6 Slice 6a — cross-colleague agents) — V38.
-- Remote namespaces this gateway has successfully queried, so ghost/conflicts/huddle can fan out
-- ambiently without a namespace-discovery primitive. Append-only; keyed on the stable peer_id.
CREATE TABLE federation_known_namespaces (
    peer_id       TEXT NOT NULL,
    namespace     TEXT NOT NULL,
    first_seen_at INTEGER NOT NULL,
    last_used_at  INTEGER NOT NULL,
    PRIMARY KEY (peer_id, namespace)
);
```

## `tribal_clusters`

```sql
-- Tribal-knowledge cluster ledger (Phase 6 Slice 6c) — V39.
-- One row per detected repeated-question cluster; survives restarts, dedups suggestions, and
-- tracks capture/dismiss + cooldown. The HITL-gated capture write itself is governed by I25.
CREATE TABLE tribal_clusters (
    cluster_id              TEXT PRIMARY KEY,
    representative_question TEXT NOT NULL,
    representative_vec      BLOB,
    occurrence_count        INTEGER NOT NULL DEFAULT 1,
    first_seen              INTEGER NOT NULL,
    last_seen               INTEGER NOT NULL,
    status                  TEXT NOT NULL DEFAULT 'pending',
    channel_id              TEXT NOT NULL,
    platform                TEXT NOT NULL,
    suggested_at            INTEGER,
    cooldown_until          INTEGER,
    captured_page_ref       TEXT
);
CREATE INDEX idx_tribal_clusters_status  ON tribal_clusters(status);
CREATE INDEX idx_tribal_clusters_channel ON tribal_clusters(channel_id);
```

## V95 — `lan_peers.proto_version` (Phase 10 FS1, 2026-11-12)

Authoritative source: `packages/gateway/src/index/lan-peer-proto-v95-sql.ts`. V94 is the incident engine's item history; V95 chains after it. The ALTER is guarded by a column probe (a step must be re-runnable). Written only by `LocalIndex.markLanPeerProto` (after a v2 handshake completed with that peer) and read by `isKnownPeer`, `lanLinkFor` and `lan.getStatus`; never lowered (`MAX`), and `addLanPeer`'s upsert does not touch it.

```sql
ALTER TABLE lan_peers ADD COLUMN proto_version INTEGER NOT NULL DEFAULT 1 CHECK (proto_version IN (1, 2));
-- 1 = never completed a Noise IK session with this gateway (a peer from before FS1, which FS3 refuses until it is upgraded); 2 = one completed (I56)
```

Every row that exists at the migration was made over the old wire and starts at 1.

## V118 — the policy freeze flag (Phase 12 Wave 5, `nimbus panic`, 2026-12-21)

Authoritative source: `packages/gateway/src/index/policy-freeze-v118-sql.ts` (`migrateIndexedV117ToV118` in `index/migrations/column-steps.ts`, registered in `steps-v114-plus.ts`).

```sql
ALTER TABLE policy_anchor_pin ADD COLUMN frozen INTEGER NOT NULL DEFAULT 0 CHECK (frozen IN (0, 1));
```

- **What it means.** `frozen = 1` after the owner ran `nimbus policy freeze` on this peer because the pinned anchor may be in someone else's hands. While it is 1 the gate keeps enforcing the last valid policy (also after a restart: `rehydrate()` verifies the persisted copy against the still-pinned key) and every policy ingestion path refuses an update, whatever key signed it (I22).
- **Who writes it.** Only `policy/policy-store.ts`: `setFrozen` sets it; `pinAnchorPubkey` (so `nimbus policy trust <newKey>`) writes 0, which is the unfreeze. Deleting the pin is never the freeze: an empty pin boots ungoverned.
- **Re-runnable.** SQLite has no `ADD COLUMN IF NOT EXISTS`, so the `ALTER` is guarded by a `PRAGMA table_info` probe. No backfill: the default gives every existing pin 0.
