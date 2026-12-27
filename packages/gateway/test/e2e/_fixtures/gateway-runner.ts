// E2E gateway runner — boots a REAL gateway (assemblePlatformServices + IPC start, the same
// boot path as src/index.ts) in a subprocess, with paths + fixtures injected via env:
//   NIMBUS_E2E_PATHS_JSON      — PlatformPaths (temp dirs + unique socket/pipe)
//   NIMBUS_E2E_SEED_VAULT_JSON — vault key→value seeds (bot tokens, mock oauth), written BEFORE
//                                assembly so the ChatOps auto-start finds them
//   NIMBUS_E2E_SEED_SCIM_JSON  — SCIM users [{externalId,userName,email,active}] + the active
//                                operator session for [identity].issuer, seeded AFTER assembly
//   NIMBUS_E2E_MIGRATION_FIXTURE_JSON — { builtin, continuityTable }: a fixture built-in registry
//                                and continuity table, handed to `assemblePlatformServices` as its
//                                composition options (ruling B1). This RUNNER is test code; the
//                                gateway itself never reads either from the environment, and the
//                                production entry points pass no composition options at all.
//                                The runner boots `builtin: null` unless the fixture names its own
//                                builtin, so no E2E reaches the real registry host — including one
//                                whose fixture sets only `continuityTable`. It also boots with NO
//                                trust feed and no snapshot (composition `trust`), so no E2E fetches
//                                the real Nimbus trust feed or gains its ledger row mid-test.
//   NIMBUS_E2E_SEED_LEGACY_JSON — { serviceId, items, scheduler }: the index rows and scheduler row
//                                a bundled connector would have left, seeded AFTER assembly
// The engine read path is bound to a deterministic stub: this harness proves the CHATOPS wiring
// (transports → identity → policy → HITL gate → dispatch → reply), not the LLM.

import { loadNimbusIdentityFromConfigDir } from "../../../src/config/nimbus-toml.ts";
import { dbRun } from "../../../src/db/write.ts";
import { makeEgressSink } from "../../../src/egress/egress-ledger.ts";
import { runAsk } from "../../../src/engine/run-ask.ts";
import type { ConnectorDispatcher } from "../../../src/engine/types.ts";
import { IdentityStore } from "../../../src/identity/identity-store.ts";
import { upsertIndexedItem } from "../../../src/index/item-store.ts";
import { assemblePlatformServices } from "../../../src/platform/assemble.ts";
import type { AssembleCompositionOptions } from "../../../src/platform/migration-boot.ts";
import { openPlatformProfile, type PlatformPaths } from "../../../src/platform/paths.ts";
import { EphemeralVault } from "../../../src/vault/ephemeral.ts";
import { createNimbusVault } from "../../../src/vault/factory.ts";

function envJson<T>(name: string): T | undefined {
  const raw = process.env[name];
  if (raw === undefined || raw === "") return undefined;
  return JSON.parse(raw) as T;
}

const injected = envJson<PlatformPaths>("NIMBUS_E2E_PATHS_JSON");
if (injected === undefined) {
  process.stderr.write("[e2e-runner] NIMBUS_E2E_PATHS_JSON is required\n");
  process.exit(1);
}
// A refusal, never a default: a test that omits sandboxDir would otherwise compile (the JSON is
// cast to PlatformPaths) and crash at the first spawn with join(undefined, ...).
if (typeof injected.sandboxDir !== "string" || injected.sandboxDir === "") {
  process.stderr.write("[e2e-runner] NIMBUS_E2E_PATHS_JSON lacks sandboxDir\n");
  process.exit(1);
}

// The profile is chosen here, as `src/index.ts` chooses it: from NIMBUS_PROFILE and the marker.
const paths = openPlatformProfile(injected);

// Seed the vault BEFORE assembly (same backing store the gateway opens).
//   NIMBUS_E2E_EPHEMERAL_VAULT=1 — the gateway gets one in-process EphemeralVault (seeded here) in
//   place of the OS store. A test whose gateway DELETES or ROTATES Vault keys (`nimbus panic`) must
//   set it: on macOS (Keychain, fixed service) and Linux (libsecret) the OS store is shared by every
//   gateway on the machine, so the real one would wipe the developer's keys and race other suites.
const vaultSeeds = envJson<Record<string, string>>("NIMBUS_E2E_SEED_VAULT_JSON") ?? {};
const ephemeralVault =
  process.env["NIMBUS_E2E_EPHEMERAL_VAULT"] === "1" ? new EphemeralVault() : undefined;
{
  const seedVault = ephemeralVault ?? (await createNimbusVault(paths));
  for (const [key, value] of Object.entries(vaultSeeds)) {
    await seedVault.set(key, value);
  }
}

// A gateway booted by a test must never raise a real OS toast on the developer's desktop (nor, on
// Windows, register a notification AUMID under HKCU via the probe). Every spawning test also sets
// this in the child env; forcing it here covers any that build the env from scratch. A test that
// needs notifications ON must set a different value explicitly.
process.env["NIMBUS_NOTIFICATIONS"] ??= "off";

const migrationFixture = envJson<NonNullable<AssembleCompositionOptions["migration"]>>(
  "NIMBUS_E2E_MIGRATION_FIXTURE_JSON",
);
// Unless the fixture names a built-in registry, the gateway boots with NONE, so no E2E reaches the
// real official host (github.io) — including a fixture that sets only `continuityTable`, which
// would otherwise fall back to the baked built-in. A test that wants one names it.
const services = await assemblePlatformServices(paths, ephemeralVault, {
  migration: { builtin: null, ...migrationFixture },
  // The baked trust feed would be fetched 5 s after boot (a real cloud call and one `registry`
  // ledger row, which can land inside a test's own row-count window).
  trust: { feed: null, snapshot: null },
});

// Seed what a bundled connector leaves behind (connector-migration e2e): its index rows and its
// scheduler row. The boot migration evaluation runs concurrently and touches only `paused` and the
// health row, so the scheduler seed sets every OTHER column, whichever of the two lands first.
interface LegacySeed {
  serviceId: string;
  items: Array<{ type: string; externalId: string; title: string }>;
  scheduler: { cursor: string; intervalMs: number; lastSyncAt: number; nextSyncAt: number };
}
const legacySeed = envJson<LegacySeed>("NIMBUS_E2E_SEED_LEGACY_JSON");
if (legacySeed !== undefined) {
  const db = services.localIndex.getDatabase();
  for (const it of legacySeed.items) {
    upsertIndexedItem(db, {
      service: legacySeed.serviceId,
      type: it.type,
      externalId: it.externalId,
      title: it.title,
      modifiedAt: legacySeed.scheduler.lastSyncAt,
      syncedAt: legacySeed.scheduler.lastSyncAt,
    });
  }
  const s = legacySeed.scheduler;
  dbRun(
    db,
    `INSERT INTO scheduler_state (service_id, cursor, interval_ms, last_sync_at, next_sync_at, status, error_msg, consecutive_failures, paused)
     VALUES (?, ?, ?, ?, ?, 'ok', NULL, 0, 0)
     ON CONFLICT(service_id) DO UPDATE SET cursor = excluded.cursor, interval_ms = excluded.interval_ms,
       last_sync_at = excluded.last_sync_at, next_sync_at = excluded.next_sync_at`,
    [legacySeed.serviceId, s.cursor, s.intervalMs, s.lastSyncAt, s.nextSyncAt],
  );
}

// Seed SCIM users + an active operator session for the configured issuer (I18 inputs).
interface ScimSeed {
  externalId: string;
  userName: string;
  email: string;
  active: boolean;
}
const scimSeeds = envJson<ScimSeed[]>("NIMBUS_E2E_SEED_SCIM_JSON") ?? [];
if (scimSeeds.length > 0) {
  const db = services.localIndex.getDatabase();
  const store = new IdentityStore(db);
  const now = Date.now();
  for (const u of scimSeeds) {
    store.upsertScimUser(
      {
        externalId: u.externalId,
        userName: u.userName,
        email: u.email,
        active: u.active,
        attrs: {},
      },
      now,
    );
  }
  const identityCfg = loadNimbusIdentityFromConfigDir(paths.configDir);
  if (identityCfg.enabled && identityCfg.issuer !== "") {
    store.upsertSession({
      issuer: identityCfg.issuer,
      externalId: "e2e-operator",
      email: "operator@acme.com",
      validatedAt: now,
      expiresAt: now + 60 * 60 * 1000,
      status: "active",
    });
  }
}

// Seed tribal clusters (Slice 6c e2e): lets a test exercise the IPC capture/list/dismiss surface
// without a live embedding run. Inserted directly into the V39 ledger.
interface TribalSeed {
  clusterId: string;
  question: string;
  channelId: string;
  platform?: string;
  occurrenceCount?: number;
}
const tribalSeeds = envJson<TribalSeed[]>("NIMBUS_E2E_SEED_TRIBAL_JSON") ?? [];
if (tribalSeeds.length > 0) {
  const db = services.localIndex.getDatabase();
  const now = Date.now();
  for (const c of tribalSeeds) {
    db.run(
      `INSERT OR REPLACE INTO tribal_clusters
         (cluster_id, representative_question, occurrence_count, first_seen, last_seen, status, channel_id, platform)
       VALUES (?, ?, ?, ?, ?, 'suggested', ?, ?)`,
      [
        c.clusterId,
        c.question,
        c.occurrenceCount ?? 3,
        now,
        now,
        c.channelId,
        c.platform ?? "slack",
      ],
    );
  }
}

// Seed session-memory turns (Slice 8 share e2e): the share-gate's collectSession reads turns from
// the session_memory store. With NIMBUS_SKIP_EMBEDDING_RUNTIME=1 the store has no embedding vector,
// so rows carry vec_rowid 0 (the store's own no-vec sentinel) — getRecentTurns reads
// chunk_text/role/created_at only.
interface SessionTurnSeed {
  sessionId: string;
  role: "user" | "assistant";
  text: string;
}
const sessionSeeds = envJson<SessionTurnSeed[]>("NIMBUS_E2E_SEED_SESSION_JSON") ?? [];
if (sessionSeeds.length > 0) {
  const db = services.localIndex.getDatabase();
  let now = Date.now();
  for (const t of sessionSeeds) {
    db.run(
      `INSERT INTO session_memory (session_id, chunk_text, vec_rowid, role, created_at)
       VALUES (?, ?, 0, ?, ?)`,
      [t.sessionId, t.text, t.role, now],
    );
    now += 1; // keep insertion order stable for getRecentTurns' created_at ordering
  }
}

// Seed tool-call-log rows (Slice 8b recipe share e2e): the recipe builder reads tool_call_log
// for the session to construct recipe steps. TEST-ONLY seam — not wired in production boot.
interface ToolCallSeed {
  sessionId: string;
  toolId: string;
  service: string;
  params?: unknown;
}
const toolCallSeeds = envJson<ToolCallSeed[]>("NIMBUS_E2E_SEED_TOOLCALLS_JSON") ?? [];
if (toolCallSeeds.length > 0) {
  const { writeToolCallLog } = await import("../../../src/db/tool-call-log.ts");
  const db = services.localIndex.getDatabase();
  let now = Date.now();
  for (const tc of toolCallSeeds) {
    writeToolCallLog(db, {
      sessionId: tc.sessionId,
      toolId: tc.toolId,
      service: tc.service,
      calledAt: now,
      durationMs: 0,
      resultEnvelope: "{}",
      status: "ok",
      params: tc.params,
    });
    now += 1; // keep insertion order stable for readToolCallLog's called_at ordering
  }
}

// Deterministic engine stub for the chatops read path (see header note). The connector tool
// layer is the file-backed sink (NIMBUS_CHATOPS_E2E_SINK_DIR, set by the test) — assemble.ts
// swaps the real bot-spawn + mesh dispatch for it, so this gateway exercises the full chatops
// WIRING (IPC, signed policy, SCIM, executor HITL gate, audit chain, I23) against a mock transport.
services.chatops?.bindAskEngine((query, namespace) =>
  Promise.resolve(`[${namespace}] oncall = alice (stub-engine answer to: ${query})`),
);

// `agent.invoke` -> the real `runAsk` pipeline, wired the same shape `gateway-main.ts` uses in
// production (paths/consent/localIndex/dispatcher/egressSink/explainRecorder), so
// `explain-last.e2e.test.ts` can prove `ask.explainLast` is reachable end-to-end over a real
// socket after a real ask. Unlike the chatops stub above — which proves transport wiring, not the
// LLM — this proves the recorder is reachable, not the model: no `conversationalAgent`/`llmRouter`
// is configured, so a non-empty index would fail to classify. Every e2e test that drives this
// fixture's `agent.invoke` keeps the index empty, which resolves deterministically via the
// `empty_index` route (`run-ask.ts`) and never touches a model or dispatches to a connector.
const stubAgentDispatcher: ConnectorDispatcher = {
  dispatch: () => Promise.reject(new Error("e2e runner: no connector dispatch configured")),
};
services.ipc.setAgentInvokeHandler((ctx) =>
  runAsk({
    ...ctx,
    paths: services.paths,
    consentCoordinator: services.ipc.consent,
    localIndex: services.localIndex,
    dispatcher: stubAgentDispatcher,
    egressSink: makeEgressSink(services.localIndex.getDatabase()),
    getTribalKbConfig: () => undefined,
    explainRecorder: services.askExplainRecorder,
  }),
);

const shutdown = (): void => {
  try {
    services.disposeSidecars?.();
  } catch {
    /* ignore */
  }
  void services.ipc
    .stop()
    .catch(() => {})
    .finally(() => process.exit(0));
};
process.on("SIGTERM", shutdown);
process.on("SIGINT", shutdown);

await services.ipc.start();
process.stdout.write(`[gateway] ready (e2e) IPC ${paths.socketPath}\n`);
