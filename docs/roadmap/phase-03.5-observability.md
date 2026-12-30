# Phase 3.5 — Observability & Developer Experience ✅

Part of the [Nimbus Roadmap](../roadmap.md).

**Goal:** Make Nimbus debuggable, composable, and trustworthy before the public `v0.1.0` release. Connectors, workflows, and the index are only as useful as your ability to see what they're doing, query them programmatically, and recover when things go wrong.

**Sequencing rationale:** Phase 3 delivers a large surface area of connectors and agentic capability. Phase 3.5 ensures that surface area is observable, configurable, and robust before it ships publicly. **Phase 3.5 remains a release prerequisite** — Phase 4 does not begin until the consolidated acceptance criteria in this section are verified on Windows, macOS, and Linux.

> **Status (2026-04-15):** Phase 3.5 is **✅ Complete**. All acceptance criteria have been verified on Windows, macOS, and Linux. `@nimbus-dev/client` is published to npm. The Starlight docs site is live. Phase 4 (Presence) was the next phase.

## Dependencies

- Phase 3 connector mesh and watcher system (health model builds on them)
- Phase 3 Extension Registry v1 (extension testing infrastructure builds on the SDK)

## Delivered on `main` (high level)

**Self-observability**

- [x] **`nimbus diag`** — snapshot over IPC; `--json`; `slow-queries` subcommand (`packages/cli/src/commands/diag.ts`, `packages/gateway/src/ipc/diagnostics-rpc.ts`)
- [x] **Metrics in diagnostics / status** — `diag.snapshot` carries index metrics (including query latency percentiles); `nimbus status --verbose` prints per-service item counts, total items, **p95** query latency, and per-connector health lines (`packages/cli/src/commands/status.ts`)
- [x] **Prometheus-compatible metrics endpoint** — localhost-only, off by default (`packages/gateway/src/ipc/metrics-server.ts`)
- [x] **Slow query logging** — ring buffer + SQLite persistence; surfaced via `nimbus diag slow-queries` (`packages/gateway/src/db/latency-ring-buffer.ts`, related DB tables)

**Connector health**

- [x] **Explicit health states** — persisted in `sync_state` (`healthy`, `degraded`, `error`, `rate_limited`, `unauthenticated`, `paused`); surfaced in IPC and **`nimbus connector list`** (`packages/gateway/src/connectors/health.ts`, CLI table)
- [x] **429 → `rate_limited`** — connectors throw `RateLimitError`; scheduler skips dispatch until retry window (`packages/gateway/src/sync/scheduler.ts`)
- [x] **Health history** — SQLite history + **`nimbus connector history <name>`** (`packages/gateway/src/connectors/health/history.ts`, `packages/cli/src/commands/connector.ts`, `packages/cli/src/commands/connector/list.ts`)
- [x] **401/403 → `unauthenticated`** — typed `UnauthenticatedError` from connectors; scheduler calls `transitionHealth` on auth loss, persisting `sync_state.health_state` + `last_error` + a `connector_health_history` row (`packages/gateway/src/sync/scheduler.ts`); per-connector throws vary by connector implementation. The state is readable via `nimbus connector list`/`status`/`history` and `nimbus doctor`. **An OS notification is raised too** since 2026-10-10 (pre-S3 item E): the scheduler's `notify` callback reaches the real `NotificationService` (`platform/notifications/`), subject to `[notifications]` and its rate limit; before that it reached a no-op, which is why this row long said no notification was delivered
- [x] **Agent caveat strings** — scoped `searchLocalIndex` / `fetchMoreIndexResults` attach **`connectorHealthCaveat`** when the `service` filter targets a non-healthy connector; unscoped `searchLocalIndex` may attach **`connectorHealthCaveats`** (capped list) for services present in the returned context window (`packages/gateway/src/engine/connector-health-caveat.ts`)

**Data layer**

- [x] **`nimbus query`** — structured filters, `--since` / `--until`, `--sql` read-only guard, `--json` / `--pretty` (`packages/cli/src/commands/query.ts`)
- [x] **Read-only local HTTP API** — `nimbus serve`; `GET /v1/items`, `/v1/items/:id`, `/v1/people`, `/v1/people/:id`, `/v1/connectors`, `/v1/audit`, `/v1/health` (`packages/gateway/src/ipc/http-server.ts`); item list filters share SQL with IPC via `packages/gateway/src/index/item-list-query.ts`
- [x] **`@nimbus-dev/client`** — typed IPC wrapper + `MockClient`; shipped from `packages/client/` with publish automation on tag `client-v*` (`.github/workflows/publish-client.yml`) until the 2026-07-16 extraction (#758) removed both from the monorepo. The package now ships from the standalone [nimbus-agent/nimbus-client](https://github.com/nimbus-agent/nimbus-client) repo and this repo consumes it from npm
- [x] **Dual CJS + ESM publish shape** — `dist/index.js` (tsc ESM) + `dist/index.cjs` (bundled `require`); `exports` exposes both; first npm publish signed off at the `client-v0.1.0` tag (`client-v*` workflow + `NPM_TOKEN`)

**Configuration**

- [x] **`nimbus config`** — `get` / `set` / `list` / `validate` / `edit` (`packages/cli/src/commands/config.ts`); telemetry keys show file vs env where wired
- [x] **`nimbus profile`** — create / list / switch / delete (`packages/cli/src/commands/profile.ts`); Gateway profile support (`packages/gateway/src/config/profiles.ts`)
- [x] **`nimbus config list` env legend** — table lists `[telemetry]` keys with env sources; footer documents additional `NIMBUS_*` overrides (Gateway `config.ts` / `assemble.ts`)

**Data integrity & recovery**

- [x] **`nimbus db verify` / `repair` / snapshot / restore / prune / backups list** — CLI + gateway `packages/gateway/src/db/*`
- [x] **Pre-migration backups + rollback tests** — backups under `<dataDir>/backups`; migration failure rollback covered in `packages/gateway/test/unit/db/migration-rollback.test.ts` (and FTS5 mismatch coverage in `verify.test.ts`)

**Telemetry**

- [x] **Opt-in pipeline** — `[telemetry]` TOML + env overrides, payload safety gate, `nimbus telemetry show` / `disable`, flush scheduler POST to configured endpoint (`packages/gateway/src/config/telemetry-toml.ts`, `packages/gateway/src/telemetry/*`, `packages/cli/src/commands/telemetry.ts`)
- [x] **Telemetry catalog (aggregate-only)** — flush + `telemetry.preview` include `connector_error_rate`, `sync_duration_p50_ms` (7d window), `connector_health_transitions`, `extension_installs_by_id`, `cold_start_ms` (Gateway assembly), plus query latency percentiles and agent invocation latency (`agent_invocation_latency_p50_ms` / `_p95_ms`, instrumented 2026-10-10: wall-clock durations of `runAsk` calls and of socket/HTTP/ChatOps `agents.*` briefs, from dispatch to `briefReady`/`briefError`, over an in-memory 1440-sample window that a restart empties; `0` until a sample exists). These are two percentile numbers, not histogram buckets; fleet and on-call-push briefs are not timed

**Documentation & extension testing**

- [x] **Starlight docs package** — `packages/docs/`; `bun run docs:build`; Pagefind search at build time; **internal links validated** on production build (`starlight-links-validator@0.23.0`, Astro 6 per Starlight peer range)
- [x] **`nimbus test` + `runContractTests`** — CLI runs manifest contract from `@nimbus-dev/sdk` before optional `bun test` (`packages/cli/src/commands/test.ts`; `runContractTests` shipped from `packages/sdk/src/contract-tests.ts` until the 2026-07-16 SDK extraction (#756) — it now comes from the published `@nimbus-dev/sdk` package, source in the standalone [nimbus-agent/nimbus-sdk](https://github.com/nimbus-agent/nimbus-sdk) repo)
- [x] **Docs hub (Phase 3.5 scope)** — Starlight site with getting started, connectors overview, query/HTTP, telemetry, client, architecture overview, FAQ, unreleased banner on home; deep per-connector pages → Phase 5+ content cadence
- [x] **Extension CI template (copy-paste)** — `docs/templates/nimbus-extension-ci.yml`; referenced from `docs/contributors/extension-author-walkthrough.md`

**Onboarding**

- [x] **`nimbus doctor`** — Bun minimum, Linux `secret-tool`, Gateway IPC + `config.validate`, `diag.snapshot` index total + per-connector health table; exit `0` / `1` / `2` for ok / warnings / hard failures (`packages/cli/src/commands/doctor.ts`)
- [x] **First-run / empty index guidance** — `nimbus start` prints next-step hints once (TTY, skip with `--no-wizard`); `nimbus ask` exits early with no connectors; Gateway `runAsk` returns onboarding text when the index has zero items

## Acceptance (all criteria met)

- [x] **`nimbus query` latency harness** — p95 < 500ms on 8k-row index; strict mode (`< 100ms`) gated by `NIMBUS_RUN_QUERY_BENCH=1`
- [x] **`bun audit --audit-level high` clean** — workspace audit passes at HIGH threshold
- [x] **`@nimbus-dev/client` published to npm** — `client-v*` tag + `NPM_TOKEN` workflow verified
- [x] **Docs editorial sign-off** — Starlight hub live; “getting started in under 10 minutes” verified on all three platforms
