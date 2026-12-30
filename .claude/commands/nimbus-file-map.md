---
name: nimbus-file-map
description: >
  Pointer index from "where does X live?" to file path, for the Nimbus monorepo.
  Use when the user asks where a subsystem, HITL gate, vault key, migration, Tauri
  allowlist, agent, connector, or RPC handler lives — or when about to grep for an
  entry-point. Faster than `Glob` for high-traffic files. Curated by hand and lags
  recent changes — treat entries as hints and verify with `Glob` / `Grep` before
  code changes.
---

# Nimbus Key File Locations

Curated pointer index. Source of truth is the working tree — verify a path with `Glob` before editing.

## Engine + Security

| File | Purpose |
|---|---|
| `packages/gateway/src/engine/executor.ts` | HITL gate (`ToolExecutor`); most security-critical file |
| `packages/gateway/src/engine/executor/hitl-required.ts` | `HITL_REQUIRED` frozen set (I2), `isOwnerOnlyActionType` (I20); both re-exported by `executor.ts` |
| `packages/gateway/src/engine/outside-origin.ts` | `isOutsideOrigin` / `isModelOrigin` / `isAgentOrigin` — the one place an action's `origin` is read (I20, I53) |
| `packages/gateway/src/engine/proposer-block.ts` | the UNVERIFIED proposer block of an agent-origin approval prompt (Phase 28 AD1) |
| `packages/gateway/src/engine/coordinator.ts` | `AgentCoordinator` — multi-agent orchestration; `AgentCoordinator.run` runs sub-tasks in parallel |
| `packages/gateway/src/engine/sub-agent.ts` | `runSubAgent` — single sub-task executor; `sub_task_results` DB lifecycle |
| `packages/gateway/src/engine/tool-output-envelope.ts` | `wrapToolOutput` — invariant `I11` envelope at LLM-facing boundary |
| `packages/gateway/src/db/tool-call-log.ts` | `writeToolCallLog` + `readToolCallLog` + `MAX_ENVELOPE_BYTES` — forensic complement to `I11` (V29) |
| `packages/gateway/src/index/tool-call-log-v29-sql.ts` | V29 — `tool_call_log` table + 3 indexes |
| `packages/gateway/src/ipc/audit-rpc.ts` | `dispatchAuditRpc` — `audit.*`; never over LAN; the Tauri allowlist has only `audit.verify`, `getSummary`, `list`, `export` |
| `packages/gateway/src/util/{base64,ed25519}.ts` | Gateway-owned base64 codec + Ed25519 keygen. Byte-identical to the SDK's, owned here because SDK 1.32.0 deprecated the whole flat-signature surface pointing at a `@nimbus-dev/sdk/signing` JWS envelope, **a different, non-interchangeable contract** — neither codec nor keygen is part of the envelope being replaced |
| `packages/gateway/src/extensions/verify-signature.ts` | The gateway's ONE seam onto the SDK's deprecated manifest-signature contract (`signManifest` / `verifyManifestSignature` / `errorToHardDisableReason`). Wrapped, not re-exported, so the deprecation stops here; when the gateway moves to the JWS envelope, this is the file that changes |
| `packages/gateway/src/extensions/canonical-json.ts` | Same seam for canonicalization — and the gateway **cannot** migrate: the spec binding does NOT NFC-normalize string values while this one does, so the two disagree on bytes for any non-ASCII string, and those bytes are load-bearing for every installed extension signature (`I16`) and every saved-tool signature (`I40`) already on disk |
| `packages/cli/src/lib/extension-signing.ts` | The CLI's own copy of that seam (`nimbus extension keygen` / `sign`). A separate copy because `cli` may not import gateway source — they are IPC-only neighbours |

## Platform Abstraction Layer

| File | Purpose |
|---|---|
| `packages/gateway/src/platform/index.ts` | PAL — `createPlatformServices()` dispatch |
| `packages/gateway/src/platform/win32.ts` | Windows platform impl |
| `packages/gateway/src/platform/darwin.ts` | macOS platform impl |
| `packages/gateway/src/platform/linux.ts` | Linux platform impl |

## Extension Sandbox (invariant `I15`)

| File | Purpose |
|---|---|
| `packages/gateway/src/platform/sandbox/sandbox-runner.ts` | `SandboxRunner` interface + `createSandboxRunner()` dispatcher (I15 entry) |
| `packages/gateway/src/platform/sandbox/sandbox-wrapper.ts` | Wrapper script — reads manifest from env, calls `runner.spawn`. **Single I15 boundary** |
| `packages/gateway/src/platform/sandbox/linux.ts` | Linux runner — bwrap + unprivileged helper (per-host network forwarder); re-exports `decideNetworkMode` / `buildBwrapArgv` from `linux/bwrap-argv.ts` |
| `packages/gateway/src/platform/sandbox/darwin.ts` | macOS runner — sandbox-exec SBPL profile generator |
| `packages/gateway/src/platform/sandbox/process-group.ts` | macOS: ends a child's whole process group with the child, or with this process |
| `packages/gateway/src/platform/sandbox/win32.ts` | Windows runner — AppContainer + `internetClient` capability, enforced via the unprivileged native `nimbus-sandbox-helper.exe` (ACL grants + Job Object + `CreateProcessW`), not FFI; per-host network filtering deferred (would need WFP callout drivers) |
| `packages/gateway/src/platform/sandbox/seccomp-filter.ts` | Default Linux seccomp BPF filter — raw bytecode; AUDIT_ARCH_X86_64 guard |
| `packages/gateway/src/platform/sandbox/{orphan-reap,win32-reap}.ts` | Windows AppContainer orphan-reap, wired at `platform/assemble.ts` boot |
| `packages/gateway/src/platform/assemble.ts` + `platform/assemble/*.ts` | Gateway composition root: `assemblePlatformServices` stays in `assemble.ts` (it re-exports the helpers' public names); its boot helpers live in `assemble/` (`scheduler-mesh`, `federation-boot`, `chatops-boot`, `llm-registry`, `fleet-boot`, `tribal-boot`, `http-sidecar-boot`, `capture-door-boot`, `incident-boot`, `extension-boot`, `computer-use-boot`, `toolgen-boot`, ...); a pin that says "exactly one" counts across the family (`security-invariants/x-assemble-family.test.ts`) |
| `packages/gateway/src/connectors/lazy-mesh/wrap-server-spec.ts` | `wrapServerSpec(spec, manifest, cwd)` — I15 wiring entrypoint |
| `packages/gateway/src/connectors/lazy-mesh/first-party-manifests.ts` | `FIRST_PARTY_MANIFESTS` — per-connector sandbox manifests; it spreads in the family files beside it (`cloud-`, `data-`, `business-`, `finops-`, `flag-`, `mail-`, `security-manifests.ts`) |
| `packages/gateway/src/connectors/lazy-mesh/connector-spawns.ts` + `connector-spawns/*.ts` | The first-party connector spawners, one file per service family; `slot-occupy.ts` puts the client in its slot |
| `packages/gateway/src-native/sandbox-helper/main.c` | Linux network launcher + forwarder: no capabilities of its own; binds the loopback listeners, relays to the wrapper's unix socket under its own seccomp allowlist |
| _(standalone repo)_ `nimbus-sdk/src/testing/sandbox-contract.ts` | `runSandboxContractTests(manifestPath)` — [nimbus-agent/nimbus-sdk](https://github.com/nimbus-agent/nimbus-sdk), published as `@nimbus-dev/sdk` — SDK API for connector authors |
| `docs/sandbox.md` | Operator-facing reference; `#platform-asymmetry` + `#windows-platform-status` |

## Extensions — Runtime (invariant `I43`, S3 extension runtime PRs 1–4)

| File | Purpose |
|---|---|
| `packages/gateway/src/extensions/approve-run.ts` | `extension.run` HITL action type; the approve/revoke path that writes a run grant (D33(c) writer) |
| `packages/gateway/src/extensions/run-grant-store.ts` | V70 `extension_run_grant` — the ONLY reader/writer of the table (D33(b)); `upsertRunGrant` / `deleteRunGrant` / `getRunGrant` |
| `packages/gateway/src/extensions/run-state.ts` | `extensionRunState` — `disabled` / `no_grant` / `grant_stale` / `ready` / `running` for `extension list`/`info` |
| `packages/gateway/src/extensions/extension-runtime.ts` | `prepareSpawn` — the I43 chokepoint; builds the runtime manifest + spawn spec for the lazy `mesh:ext:<serviceId>` slot |
| `packages/gateway/src/extensions/verified-extension.ts` | `readVerifiedExtensionForSpawn` — re-digests the live tree against the grant before every spawn |
| `packages/gateway/src/extensions/extension-stage.ts` | `stageVerifiedExtension` — the verified per-spawn COPY the extension runs from (its cwd) |
| `packages/gateway/src/extensions/tree-digest.ts` | `computeExtensionTreeDigest` — the install-gate tree digest (PR 1) |
| `packages/gateway/src/extensions/extension-run-grants.ts` / `run-grant-env.ts` | Resolve granted network/read/write paths; `isExtensionRuntimeEnabled` (`[extensions] runtime`) |
| `packages/gateway/src/extensions/extension-service-id.ts` | `deriveExtensionServiceId` — `ext_` + lowercased id, non-alphanumerics → `_` (disjoint from `mcp_`); the rule itself lives in `packages/registry-format/src/extension-id.ts`, this wrapper refuses with `ERR_EXTENSION_SERVICE_ID_INVALID` |
| `packages/registry-format/src/` | `@nimbus-dev/registry-format` — the pure (Bun-free, no gateway/cli import) registry rules shared by gateway and CLI: `index-format.ts` (signed `index.json` model + verifier), `sign.ts` (index signer), `manifest.ts` + `permissions-validator.ts` (manifest parser), `extension-id.ts`, `fingerprint.ts`, `errors.ts` (`RegistryError`) |
| `packages/gateway/src/extensions/run-extension-entry.ts` | The child-side entry role that starts the extension's MCP stdio server |

## Extensions — Dependency Resolution

| File | Purpose |
|---|---|
| `packages/gateway/src/extensions/dependency-types.ts` | Solver contracts: `ResolvedDep`, `InstallPlan`, `RegistryFetcher`, `DependencyConflict` |
| `packages/gateway/src/extensions/dependency-errors.ts` | `DependencyConflictError` / `OfflineDependencyResolutionError` / `ReverseDepBlockedError` + `is*` |
| `packages/gateway/src/extensions/dependency-graph.ts` | `resolveClosure(root, fetcher, opts)` — backtracking DFS solver |
| `packages/gateway/src/extensions/dependency-store.ts` | `recordInstall` / `clearDeps` / `forwardDeps` / `reverseDeps` over V31 `extension_dependency` |
| `packages/gateway/src/extensions/missing-dependency-registry.ts` | `missingDependencyRegistry` singleton + completeness-guard reasons |
| `packages/gateway/src/index/extension-dependency-v31-sql.ts` | V31 — `extension_dependency` table + reverse index |

## Vault + Auth

| File | Purpose |
|---|---|
| `packages/gateway/src/vault/index.ts` | `NimbusVault` interface |
| `packages/gateway/src/auth/google-access-token.ts` | Google per-service OAuth — `resolveGoogleOAuthVaultKey()`, `anyGoogleOAuthVaultPresent()` |
| `packages/gateway/src/auth/oauth-vault-tokens.ts` | Generic OAuth helpers — `getValidVaultOAuthAccessToken()`, `microsoftOAuthAccessFromConfig()` |
| `packages/gateway/src/auth/oauth-registry.ts` | OAuth provider registry — `getValidVaultAccessToken` single-flight here, `OAUTH_PROVIDERS` (google/microsoft/slack/notion/zoom/hubspot/miro/canva/figma/salesforce/mendeley/workday) in `oauth-registry/providers.ts`; `StoredOAuthTokens`/`PKCEResult` carry optional `instanceUrl` (Salesforce per-tenant host, additive) |
| `packages/gateway/src/auth/<svc>-access-token.ts` | Per-provider `getValid<Svc>AccessToken(vault)` delegating to `OAUTH_PROVIDERS.<svc>` (zoom/hubspot/miro/canva/figma). Salesforce's `getValidSalesforceAuth` returns `{ accessToken, instanceUrl }` — requires the per-tenant `instance_url` from the stored blob (no silent fallback) |

## Connectors + MCP Mesh

A **standard connector** is a triple — `connectors/<x>-sync.ts` (sync handler) + `connectors/<x>-<noun>-mapping.ts` (pure item mapper), both here under `packages/gateway/src/`, + `connectors/<x>/src/server.ts` (read-only `<x>_list/get/search`), which lives in [nimbus-agent/nimbus-mcp-servers](https://github.com/nimbus-agent/nimbus-mcp-servers) since 2026-08-27. Most connectors follow this shape: **derive the path from the connector name.** The file is the source of truth for auth, pagination, cursor shape (`{ pass }`), and `MAX_*` caps — that per-connector detail is deliberately **not** mirrored here, because it drifts. Below: shared infra, then the connectors that **deviate** from the standard shape.

### Shared connector infra

| File | Purpose |
|---|---|
| `packages/gateway/src/connectors/` | Connector mesh root; `lazy-mesh/` bundle spawns cloud/observability MCPs when vault keys exist |
| `packages/gateway/src/connectors/health.ts` | Health state machine — `transitionHealth()`; the row reads and writes, the per-event patches, the history and the announcements are in `health/` |
| `packages/gateway/src/connectors/connector-vault.ts` | Per-service OAuth helpers — `perServiceOAuthVaultKey()`, `readConnectorSecret()`; which Microsoft connector is signed in: `oauth-service-sign-in.ts`; what a removal deletes: `oauth-sign-out.ts` |
| `packages/gateway/src/connectors/connector-secrets-manifest.ts` | `CONNECTOR_VAULT_SECRET_KEYS` — per-connector PAT/API-key manifest |
| `packages/gateway/src/connectors/remove-intent.ts` | The record of a connector removal in progress (`writeRemoveIntent` / `getPendingRemoveIntents` / `clearRemoveIntent`), so an interrupted removal can be finished; the removal itself is `ipc/connector-rpc-handlers/removal.ts` |
| `packages/gateway/src/connectors/openapi-indexer-sync.ts` | OpenAPI/AsyncAPI spec indexer; `getLastSyncStats()` exposes skipped counters |
| `packages/gateway/src/connectors/_lib/` | Shared sync helpers — `fetch-outcome.ts` (`connectorFetch`: rate-limit + fetch + bytes + parse), `aws-cli.ts` (`awsCliJson` cred-scoped spawn, I1), `pagination.ts`, `http.ts`, `item-builder.ts`, `auth.ts`, `rate-limit-observer.ts` |
| `packages/gateway/src/sync/connectivity.ts` | Network connectivity probe — guards the sync scheduler against offline backoff |

### Deviating connectors (by class)

Everything else follows the standard triple. These break from it in a way worth knowing **before** you edit — open the named files for specifics.

| Class | Connectors | What's special |
|---|---|---|
| **3-legged OAuth via registry** | hubspot, miro, canva, figma, salesforce, zoom, mendeley, workday | Auth flows through `OAUTH_PROVIDERS` (`auth/oauth-registry/providers.ts`), not a static PAT. Salesforce carries a per-tenant `instance_url`; zoom also emits `zoom:transcript` (`zoom-transcript-mapping.ts` + `vttToPlainText`). |
| **OAuth sub-service** | google-meet, google-calendar | Extends the existing `google` provider (NOT a new `OAuthProvider`); reads `getValidGoogleAccessToken(vault, "google_meet")`; rides the shared google bundle spawn slot. `google_calendar` is OWN-KEY-ONLY (`GOOGLE_OWN_KEY_ONLY_SERVICES`: never the shared `google.oauth`) and its sync calls the Calendar REST API itself (`connectors/google-calendar-sync.ts`, `google-calendar-event-mapping.ts`; the Outlook calendar half is `outlook-calendar-step.ts`, the shared event contract `connectors/_lib/calendar-event-normalize.ts`; the sweep capability is `index/item-set-store.ts`). |
| **Tier-3 metadata-only, reuses cloud creds** | bigquery · cloud-logging · vertex-ai (reuse `gcp.*`) · athena · cloudwatch · sagemaker (reuse `aws.*` via `_lib/aws-cli.ts`) | No own vault key. **METADATA only** — schema/counts/config, never row/log/inference data. Each `connectors/<x>/test/no-row-data.test.ts` calls `assertNoRowDataTools`; server `src/tools.ts` exports `<X>_TOOL_NAMES` + a `cliArg` flag-smuggle guard where it shells out. |
| **Tier-3 metadata-only, own per-tenant key** | elasticsearch (`elasticsearch.url` + `.api_key`, REST via `connectorFetch`) · great-expectations (`great_expectations.results_dir`, filesystem-read, no network/creds) | Own key but still no-row-data (same `assertNoRowDataTools` gate). great-expectations' mapper is the strip site — copies aggregate scalars only, never the `unexpected_*` sample lists. |
| **Read connector with a HITL write tool** | obsidian | Emits `obsidian_note` + `backlinks` edges; the MCP server also exposes the HITL-gated `obsidian_append_to_daily_note`. |
| **Email (Tier-4), HITL send** | imap, fastmail, protonmail | `<svc>:email` — HEADERS + capped plain-text PREVIEW + attachment METADATA only, NEVER attachment bytes or full body; all → `PROSE_HEAVY_TYPES`. imap/protonmail use imapflow (IMAP) + nodemailer (SMTP) — protonmail via the ProtonMail Bridge loopback (`secure:false`, self-signed); the gateway sync reuses the shared `_lib/imap-client.ts` `fetchImapMessages` + `ImapMessageInput`. fastmail is native JMAP over HTTPS (`jmap-core.ts`, session + batched `Email/query`+`get` with `maxBodyValueBytes`). Each exposes a HITL-gated `<svc>_mail_send` gated by the existing `email.send` action type (no executor change). per-tenant host:port added to the sandbox at spawn. |
| **Local filesystem, no network (Tier-5)** | localdb, storybook, dataprofile, great-expectations | Pure path-traversal-guarded filesystem reads — no network, no DB connection, no code execution; the configured dir is added to `filesystem.read` at spawn (`phase3Add<X>Mcp`), the MCP server reads it from env. localdb (`localdb.scripts_dir`) indexes saved `.sql` files (`localdb:saved_query`); storybook (`storybook.dir`) reads the `index.json`/`stories.json` manifest (`storybook:story`); dataprofile (`dataprofile.dir`) schema-profiles `.parquet`/`.csv`/`.jsonl`/`.json` into `dataprofile:data_model` (no-row-data — parquet footer via `hyparquet`, csv header, json/jsonl keys; injectable parquet reader; `assertNoRowDataTools` contract); great-expectations reads validation-result JSON (see no-row-data row above). |

## Local Index + Migrations + DB

| File | Purpose |
|---|---|
| `packages/gateway/src/index/migrations/runner.ts` | Migration runner; one backup per run; rollback on throw. The steps are `INDEXED_SCHEMA_STEPS` in `migrations/step-table.ts`, the newest in `migrations/steps-v114-plus.ts` |
| `packages/gateway/src/index/*-v<N>-sql.ts` | Migration SQL constants (e.g., `vec-items-1536-v30-sql.ts`, `audit-session-v24-sql.ts`) |
| `packages/gateway/src/index/vec-items-1536-v30-sql.ts` | V30 — `vec_items_1536` virtual table + dim-aware delete triggers |
| `packages/gateway/src/embedding/routing.ts` | `PROSE_HEAVY_TYPES` + `EMBEDDING_DIM_*` + `isProseHeavy` helper |
| `packages/gateway/src/embedding/routing-pipeline.ts` | `RoutingEmbeddingPipeline` — dispatches by `(service, type)` |
| `packages/gateway/src/embedding/create-routing-runtime.ts` | `tryCreateRoutingEmbeddingRuntime` — hybrid factory; MiniLM fallback |
| `packages/gateway/src/search/dual-search.ts` | `vectorSearchChunksDual` — KNN over both `vec_items_*` tables |
| `packages/gateway/src/ipc/index-reembed-rpc.ts` | `dispatchIndexReembedRpc` — `index.reembed` / `index.reembedCancel`; CLI-only |
| `packages/gateway/src/index/item-store.ts` | **`upsertIndexedItemForSync` — the single depth chokepoint every connector's item write goes through** (see `nimbus-index-body-depth` skill) |
| `packages/gateway/src/index/chat-read-marker-store.ts` | **The only writer of `chat_read_marker`** (V92, Phase 10 MB4): `setChatReadMarkerRows` behind the scoped `setChatReadMarkers` sync capability, `deleteChatReadMarkersForService` for the two removal paths; readers are `index/slack-unread.ts` (`countUnreadSlackThreads`) and the briefing seam `index/chat-unread-query.ts` (`readUnreadChatThreads`) |
| `packages/gateway/src/finops/iac-cost-context.ts`, `finops/iac-cost-services.ts`, `connectors/iac-cost-field.ts`, `connectors/lazy-mesh/iac-host-cost.ts` | Phase 8 S5b: the `Cost context` field of a Terraform approval — owner cost history per cloud service, the Terraform-type-to-service table, the append-and-strip helper, the mesh host wrapper |
| `packages/gateway/src/config/iac-toml.ts`, `connectors/iac-plan-scrub.ts`, `connectors/iac-infracost-parse.ts`, `connectors/iac-infracost-field.ts`, `connectors/lazy-mesh/iac-cost-runner.ts`, `egress/iac-cost-egress.ts`, `platform/assemble/iac-cost-boot.ts` | Phase 8 S5c: the Infracost opt-in — `[iac] cost_estimator`, the plan scrubber, the v0.10 output parser, the `Cost (Infracost)` field, the sandboxed one-shot runner, the `iac_cost` egress appender, the mesh wiring |
| `packages/gateway/src/config/iac-aws-source.ts`, `connectors/lazy-mesh/iac-runner/iac-aws-credentials.ts` (the runner's door), `iac-jit-aws.ts` (AWS STS), `iac-jit-vault.ts` + `iac-jit-leases.ts` (HashiCorp Vault and its lease record), `iac-jit-session.ts` (shared), `egress/credential-egress.ts`, `scripts/structure-audit/invariants/iac-aws-credential.ts` | Phase 12 Wave 5: temporary AWS credentials for infrastructure runs (I68, static D54) |
| `packages/gateway/src/finops/` (`cost-item-contract.ts`, `cost-rollup.ts`, `cost-series.ts`, `cost-retention.ts`), `connectors/{finops-sync-transport,finops-syncables,vantage-sync,vantage-cost-mapping,k8s-cost-sync,k8s-cost-mapping,finops-connector-catalog}.ts`, `connectors/lazy-mesh/{phase3-finops,finops-manifests}.ts`, `embedding/embedding-exclusions.ts`, `config/finops-toml.ts` | FinOps cost data (Phase 10 FO2): the `cost_allocation` row contract, the stable named-series rollup, the pure `readCostSeries` reader, the 400-day retention pass, the Vantage, OpenCost and Kubecost syncables and the types that are never embedded. `finops/` is confined by static D48. |
| `packages/gateway/src/connectors/flexera-sync.ts`, `connectors/_lib/flexera-token.ts`, `connectors/flexera-credential-probe.ts`, `finops/flexera-lines.ts`, `ipc/connector-rpc-handlers/auth-flexera.ts` | Phase 8 S5a-4b: the Flexera One cost sync (token exchange, currency, top-level billing centres, `costs/aggregated` per month, per-provider writes, with providers the store holds but Flexera no longer reports cleared through `readOwnCostProvidersForMonth`, never the cursor), its probe and its three-key auth |
| `packages/gateway/src/connectors/ccf-sync.ts`, `finops/carbon-lines.ts`, `finops/carbon-view.ts`, `ipc/cost-carbon-rpc.ts`, `ipc/connector-rpc-handlers/auth-ccf.ts`, `packages/cli/src/commands/cost-carbon.ts` | Phase 8 S5a-1: the Cloud Carbon Footprint connector (`cloud_carbon_footprint`, one Vault key: the API base), its daily sync into quantity-only kgCO2e lines kept out of every cost view by `CARBON_SOURCES`, and `cost.carbon` / `nimbus cost carbon` |
| `packages/gateway/src/connectors/climatiq-sync.ts`, `finops/climatiq-lines.ts`, `finops/cost-spend-read.ts`, `config/cost-climatiq-toml.ts`, `ipc/connector-rpc-handlers/auth-single-key.ts` | Phase 8 S5a-2: Climatiq spend-based carbon (closed months, batched, input-hashed so an unchanged spend and config is never re-billed), the read-only spend capability `readCostViewSpendForMonth`, `[cost.climatiq]`, and the single-API-key auth shared with CloudHealth |
| `packages/gateway/src/finops/watershed-export.ts`, `finops/watershed-import.ts`, `ipc/cost-carbon-import-rpc.ts`, `packages/cli/src/commands/cost-carbon-import.ts` | Phase 8 S5a-3: the owner's Watershed footprint export import (local CSV, files found by header, `watershed:<16 hex>` ids, monthly carbon lines), `cost.carbonImport` and `nimbus cost carbon import` |
| `packages/gateway/src/connectors/cloudhealth-sync.ts`, `connectors/cloudhealth-credential-probe.ts`, `finops/cloudhealth-lines.ts`, `finops/provider-alias.ts`, `ipc/connector-rpc-handlers/auth-cloudhealth.ts` | Phase 8 S5a-4a: the CloudHealth cost sync (daily AWS report, month coverage planning, `fullMonths` cursor), its probe and auth, the shared vendor-name-to-provider map; the cost-platform overlap rule is `AGGREGATOR_SOURCES` in `finops/cost-view-input.ts` |
| `packages/gateway/src/connectors/databricks-usage-sync.ts`, `connectors/_lib/databricks-sql.ts`, `connectors/_lib/databricks-host.ts`, `finops/databricks-usage-lines.ts`, `finops/databricks-attribution.ts`, `ipc/cost-why-attribution-databricks.ts`, `config/cost-databricks-toml.ts` | Phase 8 S4c: Databricks usage attribution (`databricks_usage`, a companion of `databricks`; Statement Execution API client; `system.billing.usage` with a per-row list price; quantity-only DBU lines kept out of the cost views by `ATTRIBUTION_SOURCES`; the `cost why` Databricks block) |
| `packages/gateway/src/connectors/snowflake-usage-sync.ts`, `connectors/_lib/snowflake-keypair-jwt.ts`, `connectors/_lib/snowflake-sql.ts`, `connectors/snowflake-credential-probe.ts`, `finops/snowflake-usage-lines.ts`, `finops/snowflake-attribution.ts`, `ipc/cost-why-attribution-snowflake.ts`, `ipc/connector-rpc-handlers/auth-snowflake.ts`, `config/cost-snowflake-toml.ts` | Phase 8 S4b: Snowflake usage attribution (`snowflake_usage`, key-pair JWT per run, SQL API v2 client, quantity-only credit lines kept out of the cost views by `ATTRIBUTION_SOURCES`; the `cost why` Snowflake block; `connector auth snowflake`) |
| `packages/gateway/src/connectors/bigquery-jobs-sync.ts`, `connectors/_lib/bq-query.ts`, `finops/bigquery-jobs-lines.ts`, `finops/warehouse-attribution.ts`, `ipc/cost-why-attribution.ts`, `config/cost-bigquery-toml.ts` | Phase 8 S4a: BigQuery query attribution (`bigquery_jobs`, quantity-only lines kept out of the cost views by `ATTRIBUTION_SOURCES` in `finops/cost-view-input.ts`; the `cost why` block) and the generic BigQuery query runner `gcp-billing-query.ts` now calls |
| `agents/_lib/cost-why-query.ts` (deploys, pull requests, owners and, slice 14, LaunchDarkly flag changes for `nimbus cost why`; D48 keeps it out of `finops/`), `finops/{cost-line,cost-line-store,cost-import,focus-csv,cost-rules,cost-views,cost-view-input,cost-report-*,cost-template*,cost-sync-intake,cost-source-gaps,github-billing-lines,cost-bucket-map,openai-cost-lines,anthropic-cost-lines,cost-rate-price,cost-unpriced,gitlab-minutes-lines,focus-file-text,gitlab-job-lines,bitbucket-pipeline-lines,aws-ce-lines,jenkins-build-lines,azure-query-lines,gcp-billing-lines,cost-agent-split}.ts`, `connectors/{github-billing-cost-sync,cost-month-sync,ai-cost-sync,openai-cost-sync,anthropic-cost-sync,gitlab-cost-sync,gitlab-cost-fetch,bitbucket-cost-sync,bitbucket-cost-fetch,bitbucket-credential,jenkins-cost-sync,jenkins-cost-fetch,aws-billing-cost-sync,aws-billing-export,aws-cost-explorer,azure-billing-cost-sync,azure-billing-export,azure-billing-query-run,azure-cost-query,_lib/azure-token,gcp-billing-cost-sync,gcp-billing-query,gcp-billing-rescan}.ts`, `sync/cost-sync-capabilities.ts`, `config/{cost-toml,cost-gitlab-toml,cost-bitbucket-toml,cost-jenkins-toml,cost-aws-toml,cost-azure-toml,cost-gcp-toml,cost-report-toml,pack-cost-check}.ts`, `packs/bundled/finops.json`, `automation/{workflow-step-report,workflow-report-run,cost-report-render,cost-report-workflow}.ts` | The Cost Pack (Phase 7): V109 cost lines and the FOCUS import, owner allocation rules, the views and reports, scheduled report delivery (I55 `report` source), and the GitHub billing sync (`github_billing`, writes only through the bound `replaceCostLinesForMonth` capability, D24 `cost-line-confined`). |
| `packages/gateway/src/incident/` (`assemble.ts`, `incident-engine.ts`, `incident-store.ts`, `incident-erasure.ts`, `incident-retention.ts`, `trigger-sources.ts`, `trigger-facts.ts`, `incident-record-types.ts`, `lanes/*`), `incident/{proposals,proposal-store,remediation}.ts` (IC5a: the pure derivation, the only writer of `incident_proposal`, and the only builder of an engine-proposed action) with `connectors/connector-writes/{reversibility,remediation-catalog}.ts`, `agents/_lib/incident-{types,render}.ts`, `ipc/incident-rpc.ts`, `oncall-push/{push-record-selector,owner-on-call}.ts` | Incident assembly (Phase 10 IC3): the engine, the assembler and its lanes, the only writer of the V100 record tables (static D46(d)), the erasure and retention that take the pushed briefs with the records, the deterministic `incident` brief, and the push's selection of records (the three-part proof for a non-PagerDuty source). Invariant I57 (a), static D46(a). **IC4 adds:** `incident/{timeline,timeline-read,cascade,cascade-read,action-links,incident-link-mint}.ts` (the pure timeline, the 30-minute anchor-window cascade ranking, the reader of the incident links in audit rows, and the ONLY constructor of the link, static D46(e)), `engine/incident-link.ts` (the link type, its validation and the prompt cap the executor records), `audit/incident-replay.ts` (`nimbus audit replay`, in `audit/` because it verifies the egress chain), `agents/_lib/incident-render.ts` (`renderCascadeSection`, `renderTimeline`), and the `incident.timeline` and `audit.replay` methods. |
| `packages/gateway/src/incident/{predict-pass,radar,radar-read,anomaly-baseline,anomaly-series,sync-anomaly-findings,finding-store}.ts`, `config/incident-predict-toml.ts`, `index/incident-predict-v103-sql.ts` | Incident predictions (Phase 10 IC8): the 15-minute pass, the `[[incident.expect]]` radar, the hourly index anomaly baseline, sync anomaly findings; `finding-store.ts` is the only writer of `incident_finding` and `anomaly_baseline` (V103, static D46(f)); `incident.findings`, `nimbus incident findings` |
| `packages/gateway/src/prreview/prreview-build.ts`, `agents/_lib/prreview-{types,render}.ts`, `ipc/prreview-rpc.ts`, `packages/cli/src/commands/pre-review.ts` | PR pre-review (Phase 10): the read-only core over `pr_changed_file`, `pr_files_state` and GitHub `review` items (no model, no write, pinned by `prreview/prreview-confinement.test.ts`), its deterministic render, the owner-only `prreview.run` RPC and `nimbus pre-review`. |
| `packages/gateway/src/postmortem/` (`postmortem-draft.ts`, `postmortem-push.ts`, `postmortem-convert.ts`), `incident/postmortem-brief.ts`, `agents/_lib/incident-postmortem-{types,render}.ts`, `ipc/postmortem-rpc.ts`, `connectors/connector-writes/page-push-rows.ts`, `packages/cli/src/commands/incident-postmortem.ts` | Post-mortem draft and push (Phase 10 IC7a): the brief kind `incident_postmortem` (reads in `incident/`, pure render in `agents/_lib/`), the one file that meets a synthesis runner (`postmortem-draft.ts`), the owner's linked page-create push (`postmortem-push.ts`, the only `mintIncidentLink` caller besides its own module, static D46(e)), the Markdown-to-page converters, and the CLI. |
| `packages/gateway/src/runbook/` (`runbook-loader.ts`, `runbook-interpolate.ts`, `runbook-run.ts`, `runbook-types.ts`), `incident/runbook-step-store.ts`, `engine/runbook-read.ts`, `index/incident-runbook-v104-sql.ts` | Runbooks (Phase 10 IC6, I57 (c)): the loader of `<configDir>/runbooks/*.toml`, the typed-only interpolation, the ONE builder of a runbook step (`runbookStep`, `<service>.runbook.read`, static D46(g)), the only writer of `incident_runbook_step` (V104); `incident.runbooks` / `runbookRun` / `runbookDone`, `nimbus incident runbook` (`packages/cli/src/commands/incident-runbook.ts`) |
| `packages/gateway/src/debt/` (`git-history.ts`, `debt-evidence.ts`, `debt-scan.ts`, `debt-types.ts`) | Technical debt from incident evidence (Phase 10 IC7b): `nimbus incident debt`; `git-history.ts` is the only child process (bounded read-only `git`), kept out of `incident/**` so I57 (a) holds; pinned by `debt-confinement.test.ts` |
| `packages/gateway/src/incident-update/` (`update-draft.ts`, `update-send.ts`, `scribe.ts`) + `agents/_lib/incident-update-render.ts` + `ipc/incident-update-rpc.ts` | Incident updates (Phase 10 IC9b): `nimbus incident update`; the draft and the scribe are inert (the scribe's queue is metadata-only under `<dataDir>/incident-drafts/`); `update-send.ts` is the one linked owner action (D46(e)); pinned by `incident-update-confinement.test.ts` |
| `packages/gateway/src/briefing/` (`briefing-store.ts`, `briefing-scheduler.ts`, `briefing-runner.ts`, `deadline-scan.ts`, `briefing-runtime.ts`), `agents/_lib/briefing-{types,queries,build,render}.ts`, `ipc/briefing-rpc.ts` | The morning briefing (Phase 10 MB5): the scheduler and runner, the pure brief (the 18th brief kind), the deadline notices and `briefing.*` IPC. Confined to local sinks by static D45. |
| `packages/gateway/src/standing/` (`approval-learning.ts`, `standing-rule-derive.ts`, `standing-rule-capability.ts`, the rule and suggestion stores), `engine/standing-rule-step.ts`, `ipc/standing-rpc.ts` | Standing approvals (Phase 10 SA3/SA5, I55, static D44): the rule derivation, the one `standingRuleStep` the executor's `approvalPhase` runs, the suggestion learner; `nimbus approve`, `nimbus audit standing` |
| `packages/gateway/src/automation/{workflow-runner,workflow-scheduler,workflow-run-lock,workflow-steps,workflow-write-step,workflow-guard,workflow-import,workflow-bundle,cron}.ts` | Deterministic and scheduled workflows (Phase 10 SA2/SA4, workflow conditionals, signed import I59): the runner, the 60-second scheduler (the only producer of trigger `schedule`), `query`/`write` steps, the `when` guard, bundle import |
| `packages/gateway/src/connectors/connector-writes/` | The connector write table and everything keyed to it: rows, typed previews, before-state readers, refusals, reversibility, the agent door (`agent-door*.ts`, I58); `connectors/connector-write-registry.ts` is the dispatch-side classifier |
| `packages/cli/src/agent-kits/` (`apply.ts`, `removal.ts`, `status.ts`, `hook.ts`, `steer-table.ts`, `kits/`), `packages/cli/src/commands/agent*.ts` | Agent kits (Phase 28 AD7b): `nimbus agent install|status|uninstall|hook`; guidance in the agent's own config, never a security boundary |
| `packages/gateway/src/connectors/jsm-alerts.ts` (+ `jsm-alert-mapping.ts`), `packages/gateway/src/graph/deployment-edges.ts`, `packages/gateway/src/graph/regraph-once.ts`, `packages/gateway/src/deployment/graph-annotated.ts` | JSM Operations alert pass, deployed/built_by edges, the one-shot IC2 re-graph, graphing an annotated deployment (Phase 10 IC2) |
| `packages/gateway/src/index/item-history.ts` (+ `item-history-keys.ts`, `item-history-at.ts`, `item-history-retention.ts`, `item-history-v94-sql.ts`), `util/point-in-time-parse.ts`, `engine/point-in-time.ts`, `config/index-toml.ts` | **Item history and `--at`** (Phase 10 IC1, V94): `item-history.ts` is the ONLY writer of `item_history` (static D46(b)), called from `upsertIndexedItem` and `deleteItemByPrimaryKey` in `index/item-store.ts`; `item-history-keys.ts` is the tracked set derived from the connector writers; `item-history-at.ts` is the read-only reconstruction (the in/out/gap SQL clause, `annotateStateAt`, the disclosure); `item-history-retention.ts` is the daily batched prune; `util/point-in-time-parse.ts` parses `--at`; `engine/point-in-time.ts` holds the `ask --at` tool lists; `config/index-toml.ts` reads `[index] history_retention_days` |
| `packages/gateway/src/trackers/` | **The one list of ticket trackers** (Jira, Linear, GitHub): `registry.ts` (`TRACKERS`, each difference a field; `effectiveDueKind`), `epics.ts` (the pre-mortem's per-tracker epic description and sentences), `work-item.ts` (`workItemMetadata`, the one writer of the shared ticket metadata keys; `WORK_ITEM_EMITTED_KEYS` feeds the lane census). `scripts/structure-audit/check-tracker-lists.test.ts` fails on a second list |
| `packages/gateway/src/index/work-snapshot-store.ts` | **The only writer of `work_snapshot`** (V91, Phase 10 MB1): `replaceWorkSnapshotRows` behind the scoped `replaceWorkSnapshot` sync capability (`sync/sync-capabilities.ts`), `listWorkSnapshot` for readers; the static D24 rule `work-snapshot-confined` pins it. The per-sync driver is `connectors/_lib/work-snapshot-run.ts`; the interval is `[briefing]` in `config/briefing-toml.ts` |
| `packages/gateway/src/index/body-caps.ts` | `BODY_MAX_PROSE = 16_384` / 512 for everything else; surrogate-safe clamp |
| `packages/gateway/src/index/body-store-v48-sql.ts` | V48 — `item.body` + `item.body_complete`; `item_fts` repointed off `body_preview` |
| `packages/gateway/src/index/depth-default-v49-sql.ts` | V49 — backfills `sync_state.depth` `'summary'` → `'full'` (leaves `metadata_only`) |
| `packages/gateway/src/ipc/index-rebody-rpc.ts` | `index.rebody` / `index.rebodyCancel` — body backfill; CLI-only, FORBIDDEN_OVER_LAN |
| `packages/gateway/src/automation/graph-predicate.ts` | Graph predicate types/parser/evaluator |
| `packages/gateway/src/automation/watcher-engine.ts` | Watcher loop; applies `graph_predicate_json` post-filter |
| `packages/gateway/src/db/verify.ts` | `nimbus db verify` — non-destructive integrity checks |
| `packages/gateway/src/db/repair.ts` | `nimbus db repair` — targeted recovery, audit-logged |
| `packages/gateway/src/db/snapshot.ts` | Manual + scheduled snapshots |
| `packages/gateway/src/db/metrics.ts` | `IndexMetrics` — counts, embedding coverage, latency percentiles |
| `packages/gateway/src/db/latency-ring-buffer.ts` | In-memory ring buffer → `query_latency_log` |
| `packages/gateway/src/db/write.ts` | Central DB write wrapper — catches `SQLITE_FULL`, throws `DiskFullError` |

## LLM + Voice

| File | Purpose |
|---|---|
| `packages/gateway/src/llm/types.ts` | `LlmProvider`, `LlmTaskType`, `LlmModelInfo`, `LlmGenerateOptions/Result` |
| `packages/gateway/src/llm/gpu-arbiter.ts` | `GpuArbiter` — single-slot GPU VRAM mutex with activity-aware timeout |
| `packages/gateway/src/llm/ollama-provider.ts` | `OllamaProvider` — Ollama HTTP wrapper |
| `packages/gateway/src/llm/llamacpp-provider.ts` | `LlamaCppProvider` — llama-server HTTP wrapper |
| `packages/gateway/src/llm/router.ts` | `LlmRouter` — task routing, air-gap enforcement |
| `packages/gateway/src/llm/registry.ts` | `LlmRegistry` — discovery, `llm_models` DB sync |
| `packages/gateway/src/voice/service.ts` | `VoiceService` — STT (`whisper-cli`), TTS, wake-word loop. **Not wired** — no production caller constructs it |
| `packages/gateway/src/voice/tts.ts` | `NativeTtsProvider` — `say` (mac), SAPI (Win), `espeak-ng`/`spd-say` (Linux) |

## Built-in Agents

| File | Purpose |
|---|---|
| `packages/gateway/src/agents/expert.ts` | `nimbus expert <topic-or-file>` — parallel sub-agents; emits `expert.briefReady` (the prefix is the agent name, not `agents.`) |
| `packages/gateway/src/agents/impact.ts` | `nimbus impact <file-or-PR-url>` — 5-way reverse-dep blast radius |
| `packages/gateway/src/agents/_lib/findings.ts` | `ExpertBrief` / `ExpertFinding` / `Evidence` types + ranking |
| `packages/gateway/src/agents/_lib/gap-notes.ts` | Gap-note detectors (empty index, missing connector/entity/relation) |
| `packages/gateway/src/agents/_lib/render.ts` | Deterministic Markdown fallback renderer (facade; one module per brief kind under `agents/_lib/render/`) |
| `packages/gateway/src/agents/_lib/synthesize.ts` | LLM synthesis layer with deterministic fallback |
| `packages/gateway/src/agents/why.ts` + `why-peek.ts` | `nimbus why <ref>` — six-lane provenance briefs over the relationship graph |
| `packages/gateway/src/agents/glossary.ts` | `nimbus glossary [<term>]` — implicit-knowledge glossary; `glossary_term` + `glossary_pass_state` (V45/V46) |
| `packages/gateway/src/agents/decisions.ts` | `nimbus decisions` — implicit ADR extractor; `decision_record`/`_evidence`/`_pass_state` (V47) |
| `packages/gateway/src/agents/ownership.ts` | `nimbus owners [<path>]` — git-blame-derived ownership read surface; `person --owns--> file\|directory\|service` graph edges + `ownership_pass_state` (V51) |
| `packages/gateway/src/agents/security.ts`, `agents/_lib/security-{types,queries,disclosures}.ts`, `agents/_lib/render/security.ts`, `ipc/agents-rpc/{handlers,params}-security.ts`, `packages/cli/src/commands/security-brief.ts` | `nimbus security <target>` (Phase 12 slice 2): scope resolution in the handler, ranked finding groups over `security/findings/`; local socket only (`EXTERNAL_EXCLUDED_AGENT_METHODS`, `FORBIDDEN_OVER_LAN`) |
| `packages/gateway/src/agents/posture.ts`, `agents/_lib/posture-{types,scope,sources,rank,queries,disclosures}.ts`, `agents/_lib/render/posture.ts`, `ipc/agents-rpc/{handlers,params}-posture.ts`, `config/posture-toml.ts`, `packages/cli/src/commands/posture.ts` | `nimbus posture <target>` (Phase 12 Wave 2); what it ranks is stored by `connectors/wiz-issue-mapping.ts` and `connectors/kubernetes-workload-checks.ts` |
| `packages/gateway/src/agents/deps-update.ts`, `agents/_lib/deps-*.ts` (version, sections, score, upstream reader, brief), `agents/_lib/render/deps-update*.ts`, `engine/deps-read{,-executor}.ts`, `platform/deps-read-executor-slot.ts`, `servicecatalog/github-watched-repos.ts`, `ipc/agents-rpc/{handlers,params}-deps.ts`, `packages/cli/src/commands/deps{,-update}.ts` | `nimbus deps update` (Phase 12 slice 7): open dependency-bot PRs scored; the one upstream read is `github.deps.read` through the late-bound read-only executor (I66, D53); local socket only |
| `packages/gateway/src/connectors/connector-writes/security{,-reversibility}.ts`, `security/triage/{resolve-finding,triage-verbs}.ts`, `ipc/security-triage-rpc.ts` (routed in `ipc/server/dispatchers/core-rpcs.ts` `tryDispatchSecurityTriageRpc`), `platform/security-triage-executor-slot.ts`, `engine/run-ask.ts` `buildSecurityTriageExecutor`, `connectors/sonarqube-hotspot-{mapping,sync}.ts`, `packages/cli/src/commands/security-triage.ts` | Security triage (Phase 12 slice 5): four Wave 3 write rows, the finding resolver and verb table, the owner-only IPC door `security.triage` (cli/ui; off LAN, demo, Tauri, HTTP, MCP), the late-bound human-only executor, SonarQube hotspots indexed as `security_hotspot`, and `nimbus security triage`; AC4 in `security-invariants/x-security-triage-ac4.test.ts` |
| `packages/gateway/src/connectors/connector-writes/aws-cost-{rows,readers,reversibility}.ts`, `connectors/testing/aws-cost-fixtures.ts`, `connectors/lazy-mesh/phase3-cloud.ts` `AWS_COST_HOSTS` | AWS cost writes (connectors 0.28.0): ten write rows (nine Wave 4, the tag update Wave 3), their before-state readers and inverses, and the fixed cost hosts the aws spawn may reach |
| `packages/gateway/src/connectors/connector-writes/azure-cost-{rows,readers,reversibility}.ts`, `connectors/testing/azure-cost-fixtures.ts`, `connectors/testing/connector-write-registrations/analysis-checks.ts` `isPassedToTypedParam` | Azure cost writes (connectors 0.29.0): six write rows (the three budget rows Wave 4, the three Advisor rows Wave 3), their before-state readers and inverses; the write scan follows a registrar passed positionally to a function whose parameter is typed `WriteToolRegistrar` |
| `packages/gateway/src/connectors/connector-writes/gcp-cost-{rows,readers,reversibility}.ts`, `connector-writes/cost-{captures,saving-text}.ts`, `connectors/testing/gcp-cost-fixtures.ts`, `lazy-mesh/phase3-cloud.ts` `GCP_COST_HOSTS` | GCP cost writes (connectors 0.30.1): seven write rows (the three budget rows Wave 4, the four recommendation marks Wave 3), their before-state readers and inverses, the capture and saving helpers shared with Azure, and the gcp spawn's cost hosts |
| `packages/gateway/src/connectors/connector-writes/vantage-cost-{rows,readers,reversibility}.ts`, `connectors/testing/vantage-cost-fixtures.ts`, `connector-writes/confirm-template.ts` `IDENTIFIER_PLACEHOLDERS` | Vantage budget writes (connectors 0.31.0): three Wave 4 write rows, their before-state reader and inverse, and the per-row exemption that lets a confirm text name a Vantage `budgetToken` (an object id, not a credential) |
| `packages/gateway/src/connectors/connector-writes/kubecost-cost-{rows,readers,reversibility}.ts`, `connectors/testing/kubecost-cost-fixtures.ts` | Kubecost budget writes (connectors 0.32.0): three Wave 4 write rows, their before-state reader (`kubecost_budget_get`) and the update's inverse |
| `packages/gateway/src/ipc/cost-owner-write-rpc.ts`, `ipc/server/dispatchers/cost-owner-write-rpcs.ts`, `packages/cli/src/commands/cost-owner-write.ts` | `cost.ownerWrite` (`nimbus cost budget create`, `nimbus cost anomaly answer`): the owner's door to the never-offered budget creates of nine vendors and the CloudHealth anomaly feedback |
| `packages/gateway/src/connectors/connector-writes/{datadog,cloudhealth,flexera}-cost.ts`, `cost-budget-writes.ts`, `cost-amounts.ts`, `connectors/testing/{installed-cost-connectors,cost-0-36-fixtures}.ts` | Datadog, CloudHealth and Flexera cost writes (connectors 0.36.0): nine Wave 4 budget rows, the anomaly feedback and the recommendation status (Wave 3), their before-state readers and inverses; what budgets with amounts by month and group share; and the installed connectors run over an object in memory, for the tests |
| `packages/gateway/src/connectors/connector-writes/cloudzero-cost-{rows,readers,reversibility}.ts`, `connectors/testing/cloudzero-cost-fixtures.ts` | CloudZero writes (connectors 0.33.0, tools only): three Wave 4 budget rows and two Wave 3 status rows, their before-state readers (`cloudzero_budget_get`, `cloudzero_insight_get`, `cloudzero_recommendation_get`) and the inverses |
| `packages/gateway/src/connectors/gitguardian-incident-mapping.ts` (`mapGitguardianIncidentToItem`, `shapeOccurrence`), `connectors/gitguardian-{api,sync}.ts` (`createGitguardianSyncable`; registered in `platform/assemble-sync-registrations-security.ts`), `security/findings/projections.ts` (`gitguardian:secret_incident`), `connectors/lazy-mesh/{phase3-security-quality,security-manifests}.ts` | GitGuardian secret incidents (Phase 12 slice 4): the index guard, built field by field so no secret hash, match or share link is stored; the projector to a `secret` finding; the MCP spawn (fails closed on an unsafe `gitguardian.api_url`) and its manifest; acceptance criterion 3 end to end in `packages/gateway/test/integration/security/gitguardian-secret-drop.test.ts` |
| `packages/gateway/src/connectors/github-security-sync.ts`, `connectors/github-security/{alert-request,alert-mapping,read-list,read-state}.ts`, `sync/github-alert-capabilities.ts` | GitHub's own security alerts (`github_security`, a companion of `github`): the one file that asks for leaked secrets (I74, D60), one alert as an item, one list read whole or by its changes, and the cursor that remembers what was read. What the report says of it: `agents/_lib/github-alert-{coverage,words}.ts` |
| `packages/gateway/src/connectors/guardduty-sync.ts`, `connectors/guardduty/{guardduty-client,threat-mapping,read-region,region-state}.ts`, `sync/threat-capabilities.ts`, `config/aws-security-toml.ts`, `platform/assemble/aws-security-boot.ts` | The threats Amazon GuardDuty found (`guardduty`, a companion of `aws`, off until `[aws_security]` turns it on): the run, the three read commands, one threat as an item, one Region's turn, and the cursor that remembers what was read. What the reports say of it: `agents/_lib/{aws-security-coverage,guardduty-coverage}.ts`, `posture-guardduty.ts` |
| `packages/gateway/src/connectors/securityhub-sync.ts`, `connectors/securityhub/{hub-client,hub-mapping,read-hub-region,hub-region-state}.ts`, `connectors/_lib/{aws-security-run,aws-region-ask,aws-text}.ts` (shared with GuardDuty), `security/findings/projection-securityhub.ts` | The findings of AWS Security Hub (`securityhub`, a companion of `aws`, off until `[aws_security]` turns it on), in `nimbus posture` and `nimbus security`: `agents/_lib/{securityhub-coverage,posture-securityhub}.ts` |
| `packages/gateway/src/incident/{threat-sources,threat-record,threat-selection,threat-engine,threat-related,owner-records,outage-records}.ts`, `agents/_lib/threat-record-render.ts`, `ipc/incident-rpc/threat.ts`, `platform/assemble/threat-records-boot.ts` | The incident records of security threats (I75, D61): which threats get one, the step after each sync and every 2 minutes, what belongs to an attack sequence, the owner's reads, and `OUTAGE_RECORDS`, which every other reader of incident records uses |
| `packages/gateway/src/agents/excellence.ts`, `agents/_lib/excellence-{types,queries,disclosures,security}.ts`, `agents/_lib/render/excellence.ts`, `ipc/agents-rpc/handlers-excellence.ts`, `ipc/_lib/excellence-security-caller.ts`, `packages/cli/src/commands/excellence.ts` | `nimbus excellence` (Phase 8 S6): the scope, the change / flags / incidents / security lanes in parallel, then DORA for the top 3 (the security lane, Phase 12 slice 9, is filled only for a local `cli`/`ui` caller: `excellenceSecurityAllowed`); `requireExcellenceParams` in `ipc/agents-rpc/params-people.ts`; MCP `getServiceExcellence` in `packages/cli/src/mcp/agent-tools.ts` |
| `packages/gateway/src/connectors/split-env-state.ts` | Phase 8 S2d: one Split environment definition reduced to `{ killed, single }`; `envKey`. The sync (`split-sync.ts` `readChanges`) builds `metadata.env_rollout` / `env_rollout_complete`, and `flags/stale-flags.ts` `judgeSplit` reads them |
| `packages/gateway/src/flags/` | Phase 8 S2a: `stale-flags.ts` (the P8-6 stale rule, `selectFlagRows`), `flag-bindings.ts` (the `feature_flags` binding SQL shared with `nimbus cost why`); IPC in `ipc/flags-rpc.ts`, briefing section in `agents/_lib/briefing-flags-section.ts` |
| `packages/gateway/src/servicecatalog/service-view.ts`, `ipc/services-rpc.ts`, `ipc/server/dispatchers/services-rpcs.ts`, `packages/cli/src/commands/services.ts` | The service view behind `nimbus services list` / `show` (Phase 8 S1d-1; Backstage since S1c): declared + Backstage + catalog-info + CODEOWNERS in that order, each owner sourced |
| `packages/gateway/src/connectors/launchdarkly-segments.ts`, `packages/gateway/src/connectors/flagsmith-catalog.ts`, `packages/gateway/src/connectors/statsig-sync.ts`, `packages/gateway/src/ipc/connector-rpc-handlers/auth-statsig.ts`, `auth-gateway-only.ts` | Feature-flag reads (Phase 8 S2b): LaunchDarkly segments/experiments, Flagsmith environments/segments, the read-only Statsig connector and its auth |
| `packages/gateway/src/connectors/azure-devops-sync.ts`, `packages/gateway/src/connectors/azure-devops/`, `packages/gateway/src/ipc/connector-rpc-handlers/auth-azure-devops.ts`, `packages/gateway/src/config/azure-devops-toml.ts`, `packages/gateway/src/agents/_lib/azure-gaps.ts`, `packages/gateway/src/util/azure-repo-name.ts` | Azure DevOps tickets, pull requests and builds: the one request function, the change stream of each project, the pull request lists (`pull-requests.ts`), the builds (`builds.ts`, `build-row.ts`), the round both share (`each-project.ts`), "assigned to me", the rows, opening one item, the one form of a repository's name, sign-in, `[azure_devops]`, and what the reports say when a project was not read |
| `packages/gateway/src/connectors/{prometheus-sync,prometheus-api,grafana-sync,datadog-sync,cloudwatch-sync,cloudwatch-log-groups}.ts`, `packages/gateway/src/connectors/monitoring/`, `packages/gateway/src/index/{alert-episode-store,quiet-monitoring-alerts}.ts`, `packages/gateway/src/ipc/connector-rpc-handlers/auth-prometheus.ts`, `packages/gateway/src/config/monitoring-toml.ts` | Monitoring alerts: the Prometheus and Alertmanager reads, Grafana's dashboards and alerts, Datadog's monitors, alerts and downtimes, CloudWatch's alarms, mute rules and log groups, the rules every monitoring tool shares (episodes, item, mutes, base address), the stored alerts read back, sign-in, `[monitoring]` |
| `packages/gateway/src/connectors/backstage-sync.ts`, `packages/gateway/src/ipc/connector-rpc-handlers/auth-backstage.ts`, `packages/gateway/src/servicecatalog/catalog-ref.ts`, `packages/gateway/src/connectors/safe-base-url.ts` | The read-only Backstage connector (Phase 8 S1c, gateway-only), its auth handler, `catalog_ref` parsing, the shared https-or-loopback base check |
| `packages/gateway/src/servicecatalog/file-owner-lookup.ts`, `packages/gateway/src/engine/who-owns-tool.ts`, `packages/gateway/src/engine/agent-tool-guidance.ts` | "Who owns this file?" (Phase 8 S1d-2): CODEOWNERS answer + the service's owners, read by `nimbus owners` lane 3 and the `who_owns` ask tool; the ask agents' constant instruction text |
| `packages/gateway/src/servicecatalog/{repo-file-store,repo-file-fetch,codeowners,catalog-info}.ts`, `connectors/{repo-file-fetchers,github-side-passes,github-rest-support}.ts`, `sync/repo-file-capabilities.ts` | Phase 8 S1b: CODEOWNERS / catalog-info.yaml fetched for bound repos (V111 `repo_file`, rule `repo-file-confined`) and their parsers |
| `packages/gateway/src/connectors/{github-bot-prs,github-sync-cursor,github-bot-pr-parse,github-bot-pr-renovate,github-bot-pr-shared}.ts`, `packages/gateway/src/config/nimbus-toml/github.ts`, `packages/gateway/src/connectors/testing/github-bot-prs-harness.ts` | Phase 12 slice 6: the hourly Dependabot/Renovate PR pass over watched repos (`githubWatchedRepos()` in `sync/repo-file-capabilities.ts`: declared services + Backstage + `[github] watch_repos`, cap 50), its per-repo cursor state, the bot-PR parser, and the `[github]` loader |
| `packages/gateway/src/connectors/{filesystem-v2-imports,filesystem-v2-code-files}.ts` | Phase 12 slice 6: `code_import` items (modules a JS/TS or Python file imports, pruned per completed root); the code-file walk and JS/TS symbol extraction moved to `filesystem-v2-code-files.ts` |
| `packages/gateway/src/connectors/filesystem-v2-code-symbols.ts` (and its folder) | The Python and Go declaration scanner behind `code_symbol`: blanks strings and comments, then matches declarations at the start of a line |
| `packages/gateway/src/connectors/filesystem-v2-symbols.ts` | The `code_symbol` pass (exported symbols per root, mtime-gated) and its per-root prune: a re-read file keeps only its current symbols; after a complete walk, rows of files no longer listed are deleted. Moved out of `filesystem-v2-sync.ts` 2026-12-21 |
| `packages/gateway/src/servicecatalog/` | Phase 8 S1a: `declared-projection.ts` projects `nimbus.toml` services into `service` items + the `catalog` namespace on `service:<id>`; `catalog-refresh.ts` runs it at boot and after each sync |
| `packages/gateway/src/agents/{premortem,negotiate,changelog,standup,oncall}.ts` | The five agents added after `ownership` — `nimbus pre-mortem`, `negotiate`, `changelog`, `standup`, `oncall`. `changelog` and `standup` keep a sibling `*-queries.ts`; `oncall`'s query module is `agents/_lib/oncall-queries.ts` (moved 2026-10-02 so `oncall-push/` can import it under D22(d)); the pull request and the CI run behind a deployment come from `agents/_lib/deployment-links.ts`, shared with the incident record and `nimbus cost why` |
| `packages/gateway/src/index/oncall-now-query.ts`, `index/oncall-shift-types.ts`, `connectors/{oncall-shift-items,pagerduty-oncall,jsm-oncall}.ts`, `ipc/oncall-now-rpc.ts`, `engine/oncall-now-tool.ts`, `packages/cli/src/commands/oncall-now.ts` | On-call handoff brief (Phase 17, 2026-11-16): `index/oncall-handoff-query.ts`, `ipc/oncall-handoff-rpc.ts`, `packages/cli/src/commands/oncall-handoff.ts` (read-only, no agent emitter). On-call shifts (Phase 10 MB3, 2026-11-11): the `oncall_shift` item model, the two refresh steps inside the pagerduty and jira syncs, the read-time reader `queryOncallNow`, `oncall.now`, `nimbus oncall now` and the `oncall_now` agent tool. Architecture: `docs/architecture/briefings-and-shifts.md` § On-call shifts |
| `packages/gateway/src/oncall-push/` | The on-call pushed brief (2026-10-02, default-off `[oncall.push]`, `config/oncall-push-toml.ts`): `push-selector.ts` (which incidents qualify), `push-runner.ts` (assembles the deterministic `oncall` brief as the derived `push` ClientKind), `push-store.ts` (`pushed_brief` + `oncall_push_state`, V64), `push-sinks.ts` (the `oncall.briefPushed` gateway event; the OS toast records `skipped`), `push-runtime.ts`. IPC `ipc/oncall-push-rpc.ts`; CLI `packages/cli/src/commands/oncall-pushed.ts` |

## Metrics + CI/CD

| File | Purpose |
|---|---|
| `packages/gateway/src/metrics/dora.ts` | Four pure DORA calculators, written in `metrics/dora/`: `deploymentFrequency`, `leadTimeForChanges`, `changeFailureRate`, `mttr` |
| `packages/gateway/src/metrics/dora-config.ts` | `ServiceConfig` type + URN parser + provider→service-column map |
| `packages/gateway/src/preflight/preflight.ts` | Pure pre-deploy check — three counts (P1 incidents, failing CI, PR conflicts) |
| `packages/gateway/src/ipc/metrics-rpc.ts` | `dispatchMetricsRpc` — `metrics.dora` |
| `packages/gateway/src/ipc/preflight-rpc.ts` | `dispatchPreflightRpc` — `deploy.preflight` |
| `packages/cli/src/commands/metrics.ts` | `nimbus metrics dora --service <id>` |
| `packages/cli/src/commands/deploy.ts` | `nimbus deploy preflight --service <id> --target-ref <ref>` |
| `packages/github-actions/preflight-query/` | First-party Action — wraps `GET /v1/preflight/deploy` |
| `packages/gateway/src/deployment/annotate.ts` | Pure post-deploy annotation — upserts `item` + V28 `deployment_items` shadow + audit |
| `packages/gateway/src/deployment/external-id.ts` | Stable `external_id` derivation (provider + run + job; service + env + sha without a run id) |
| `packages/gateway/src/deployment/types.ts` | `DeploymentAnnotateInput` / `DeploymentAnnotateResult` |
| `packages/gateway/src/ipc/deployment-rpc.ts` | `dispatchDeploymentRpc` — internal `deployment.annotate` (NOT in renderer allowlist) |
| `packages/gateway/src/ipc/http-write-routes.ts` | `dispatchWriteRoute` — invariant `I13` (allow-list in `ipc/http-write-routes/allowlist.ts`, handlers in `ipc/http-write-routes/`) |
| `packages/gateway/src/ipc/http-auth.ts` | `requireBearer` + `tokenFingerprint` — reads `http_api.deployment_token` |
| `packages/gateway/src/ipc/http-rate-limit.ts` | `HttpWriteRateLimiter` — per-token sliding window (60 req/min) |
| `packages/cli/src/commands/deploy-annotate.ts` | `nimbus deploy annotate --service --sha --target-ref --env --status` |
| `packages/github-actions/annotate-action/` | First-party Action — wraps `POST /v1/deployments` |

## IPC

| File | Purpose |
|---|---|
| `packages/gateway/src/ipc/` | JSON-RPC 2.0 server (`<namespace>-rpc.ts` dispatchers) |
| `packages/gateway/src/ipc/agents-rpc.ts` | `dispatchAgentsRpc`, the handler map and the fleet/external tables; the validators and handlers are in `ipc/agents-rpc/` (`file-param.ts` holds I36's `requireFileParam`) |
| `packages/gateway/src/ipc/llm-rpc.ts` | `dispatchLlmRpc` — `llm.listModels` / `llm.getStatus` |
| `packages/gateway/src/ipc/voice-rpc.ts` | `dispatchVoiceRpc` — `voice.*` |
| `packages/gateway/src/ipc/updater-rpc.ts` | `dispatchUpdaterRpc` — `updater.getStatus/checkNow/applyUpdate` (the `updater.rollback` stub was removed in Phase 9 slice 4c-2a; the desktop app rolls back itself) |
| `packages/gateway/src/ipc/http-server.ts` | Read-only local HTTP API (`localhost`, `SQLITE_OPEN_READONLY`): the ordered request pipeline |
| `packages/gateway/src/ipc/http-server/` | The HTTP API's route families: `_shared.ts` (scoped-read gate, params), `metrics-reads`, `admin-reads`, `data-reads`, `resolve-reads`, `egress-reads`, `run-reads`, `clip-related`, `write-seams`, `options` |
| `packages/gateway/src/ipc/http-routes.ts` | `HTTP_ROUTES` — source of truth for OpenAPI drift gate |
| `packages/gateway/src/ipc/openapi-loader.ts` | `loadOpenApiJsonBytes` — cached YAML→JSON for `GET /v1/openapi.json` |
| `packages/gateway/openapi/v1.yaml` | OpenAPI 3.1 schema; serves `/v1/metrics/dora`, `/v1/preflight/deploy`, `POST /v1/deployments` |
| `packages/gateway/src/ipc/metrics-server.ts` | Prometheus endpoint (`localhost`, off by default) |
| `packages/gateway/src/ipc/lan-crypto.ts` | NaCl box keypair only (`generateBoxKeypair`, `boxKeypairFromSecretKey`); nothing here seals (static D47) |
| `packages/gateway/src/ipc/lan-noise.ts` | Noise Protocol Framework from `node:crypto`: IK, AES-256-GCM, SHA-256, X25519 (invariant `I56`) |
| `packages/gateway/src/ipc/lan-session.ts` | v2 first frame, the IK drivers, records, chunking, rekey every 1,024 records |
| `packages/gateway/src/ipc/lan-wire.ts` | Frame caps, service interfaces and framing helpers for the LAN wire |
| `packages/gateway/src/federation/lan-link.ts` | `lanLinkFor` — the per-peer outbound link policy (the protocol record write) |
| `packages/gateway/src/ipc/testing/` | Test-only LAN scenarios (raw v2 client, recording proxy, the FS-A1 attacker); skipped by the structure audit |
| `packages/gateway/src/ipc/lan-pairing.ts` | `PairingWindow` — single-use base58 code, 5-min expiry |
| `packages/gateway/src/ipc/lan-rate-limit.ts` | `LanRateLimiter` — per-IP sliding window |
| `packages/gateway/src/ipc/lan-rpc.ts` | `LanError`, `checkLanMethodAllowed` — invariant `I5` |
| `packages/gateway/src/ipc/lan-server.ts` | `LanServer` — `Bun.listen` TCP; length-framed RPC over a Noise IK session (v2) a v1 first byte gets no reply |

## Updater

| File | Purpose |
|---|---|
| `packages/gateway/src/updater/updater.ts` | `Updater` state machine — manifest, semver, download, Ed25519 verify, install |
| `packages/gateway/src/updater/manifest-fetcher.ts` | `fetchUpdateManifest` — typed fetch with `AbortController` timeout |
| `packages/gateway/src/updater/signature-verifier.ts` | `verifyBinarySignature` — Ed25519 over SHA-256 |
| `packages/gateway/src/updater/public-key.ts` | Embedded Ed25519 pubkey; `NIMBUS_DEV_UPDATER_PUBLIC_KEY` override for tests |

## Telemetry + Config + Perf

| File | Purpose |
|---|---|
| `packages/gateway/src/telemetry/collector.ts` | Opt-in telemetry — aggregate counters only, no content |
| `packages/gateway/src/config/profiles.ts` | Named config profiles (`work`, `personal`): settings and role packs only, credentials and index are shared |
| `packages/gateway/src/perf/` | B2 bench harness — `bench-harness.ts`, `HistoryLine`, `bench-cli.ts` |

## CLI

| File | Purpose |
|---|---|
| `packages/cli/src/index.ts` | CLI entry point |
| `packages/cli/src/ipc-client/` | IPC client + consent channel |
| `packages/cli/src/commands/query.ts` | `nimbus query` — structured query with `--sql` guard |
| `packages/cli/src/commands/config.ts` | `nimbus config get/set/list/validate/edit` |
| `packages/cli/src/commands/profile.ts` | `nimbus profile create/list/switch/delete` |
| `packages/cli/src/commands/diag.ts` | `nimbus diag` — diagnostic snapshot; `slow-queries` subcommand |
| `packages/cli/src/commands/doctor.ts` | `nimbus doctor` — environment health |
| `packages/cli/src/commands/telemetry.ts` | `nimbus telemetry show/disable` |
| `packages/cli/src/commands/expert.ts` | `nimbus expert` — calls `agents.expert`, streams Markdown |
| `packages/cli/src/commands/impact.ts` | `nimbus impact` — calls `agents.impact`; `--json` / `--service` filter |
| `packages/cli/src/commands/bench.ts` | `nimbus bench` — `Bun.spawn` wrapper around `bench-runner.ts` |
| `packages/cli/src/commands/index-cmd.ts` + `index-cmd/{reembed,rebody,regraph}.ts` | `nimbus index <subcommand>` — each IPC-driven, `reembed` and `rebody` with progress streaming |
| `packages/cli/src/commands/team.ts` + `team/{args,consent,vault-rpc,federation-rpc}.ts` | `nimbus team` — discover/pair/namespace/query/who-knows/consent/listen (federation) |
| `packages/cli/src/commands/identity.ts` | `nimbus identity` — OIDC login/status/logout/bind/unbind (`I18`) |
| `packages/cli/src/commands/scim.ts` | `nimbus scim` — status/set-token (SCIM v2 provisioning) |
| `packages/cli/src/commands/share.ts` | `nimbus share` — create/list/prune/pubkey/approve/reject (`I27`); `--as-recipe` |
| `packages/cli/src/commands/tui.tsx` | `nimbus tui` entry — gateway check, fallback detection, Ink |
| `packages/cli/src/tui/App.tsx` + `Conversation.tsx`, `use-gateway-events.ts`, `use-reconnect.ts` | TUI root — the one-column layout, the gateway subscriptions and the reconnect |
| `packages/cli/src/tui/state.ts` + `tui-store.ts` | Reducer and store: `idle` / `submitting` / `streaming` / `awaiting-hitl` / `disconnected`, and the printed entries |
| `packages/cli/src/tui/keyboard.ts` + `use-keyboard.ts`, `use-run-control.ts` | TUI keys (input box, approval box), stop and exit |
| `packages/cli/src/tui/commands-menu.ts` + `use-standup.ts` | TUI `/` commands: which line is one, the menu, the lists; `/standup` over IPC |

## SDK / Client / Standalone client repos

| File | Purpose |
|---|---|
| `packages/gateway/src/clips/*` | Gateway web-clip surface — `PairingWindowController` (I30) + `clip-token-store.ts`; ingest via `POST /v1/clips` (the browser extension itself is the standalone repo below) |
| `packages/gateway/src/clips/pdf/` | Clip a PDF by URL (`POST /v1/clips/pdf`, I65): `pdf-fetch.ts` (the guarded download, the I65 site; one `clip_fetch` row per hop) with `pdf-hop.ts` (pure per-hop URL and address checks) and `pdf-body.ts` (content-type, 10 MiB and `%PDF-` gates); `clip-pdf-service.ts` (busy slot, proxy and confine refusals, fetch, extract, clip payload); `pdf-extract-runner.ts` (the sandboxed one-shot child) with `pdf-extract-role.ts` (the `__nimbus-pdf-extract` role, the only `unpdf` importer) and `pdf-extract-reply.ts` (the parent's guard over the child's stdout); `pdf-title.ts` (Info.Title vs file name); `__fixtures__/pdf-fixtures.ts` + `pdf-fetch.test-helpers.ts` (test PDFs and a fake fetcher) |
| `packages/gateway/src/config/clips-toml.ts` | `[clips] pdf_hosts`: the owner's list of private hosts a PDF clip may reach; normalised per entry, bad entries dropped with a reason, read per request |
| `packages/gateway/src/util/ip-address.ts` | The one address parser and classifier (`classifyAddress`: public / private / local; unparseable fails closed), shared by `safe-fetch.ts`'s `isPrivateAddress`, `toolgen-address-guard.ts` and the PDF fetcher |
| `packages/gateway/src/platform/sandbox/bounded-collect.ts` | Drains a one-shot child under a wall clock and an output cap; shared by `iac-cost-runner.ts` and `clips/pdf/pdf-extract-runner.ts` |
| `packages/gateway/src/platform/assemble/clip-pdf-boot.ts` | Builds the gateway's one PDF clip service and its extractor at boot (skipped in a demo root) |
| `packages/gateway/src/egress/clip-fetch-egress.ts`, `scripts/structure-audit/invariants/{clip-fetch-egress,pdf-extract-role}.ts` | The `clip_fetch` class's sole appender; static D22 (clip-fetch) and D33(e) (`__nimbus-pdf-extract` confinement) |
| _(standalone repo)_ | `@nimbus-dev/sdk` — [nimbus-agent/nimbus-sdk](https://github.com/nimbus-agent/nimbus-sdk) (npm, MIT) — extension-authoring contract; the connectors consume the published package |
| _(standalone repo)_ | `@nimbus-dev/connectors` — [nimbus-agent/nimbus-mcp-servers](https://github.com/nimbus-agent/nimbus-mcp-servers) (npm, AGPL-3.0-only) — the first-party MCP connectors as ONE package; the gateway bundles all but a few of them into its binary via `BUNDLED_CONNECTORS` (Readwise ships as a signed extension). Per-connector SYNC handlers stay here in `gateway/src/connectors/` |
| _(standalone repo)_ | `@nimbus-dev/client` — [nimbus-agent/nimbus-client](https://github.com/nimbus-agent/nimbus-client) (npm, MIT) — `NimbusClient`, `MockClient`; `packages/cli` and the VS Code extension consume the published package |
| _(standalone repo)_ | VS Code extension — [nimbus-agent/nimbus-vscode](https://github.com/nimbus-agent/nimbus-vscode) (Marketplace + Open VSX) |
| _(standalone repo)_ | Web clipper — [nimbus-agent/nimbus-web-clipper](https://github.com/nimbus-agent/nimbus-web-clipper) (Chrome + Firefox MV3) |

## Tauri UI (frontend + Rust bridge)

| File | Purpose |
|---|---|
| `packages/ui/src-tauri/src/gateway_bridge.rs` | Rust IPC bridge — `ALLOWED_METHODS`, `NO_TIMEOUT_METHODS`, `GLOBAL_BROADCAST_METHODS`; invariant `I7` |
| `packages/ui/src-tauri/src/tray.rs` | System tray icon, menu, state forwarding |
| `packages/ui/src-tauri/src/quick_query.rs` | Quick Query window lifecycle, its global hotkey's name, `hotkey_failure` |
| `packages/ui/src-tauri/src/hitl_popup.rs` | HITL popup window lifecycle |
| `packages/ui/src-tauri/src/lib.rs` | Tauri app entry — plugins, tray init, global shortcut, macOS accessory mode |
| `packages/ui/src-tauri/capabilities/` | What each window's page may ask of Tauri: `default.json` for every window, `quick-query.json` lets that popup close itself |
| `packages/ui/src-tauri/tauri.conf.json` | CSP + window config (invariant `I8`) |
| `packages/ui/src/ipc/client.ts` + `client/` | `createIpcClient()`; the type (`client-types.ts`), `parseError()` (`replies.ts`) and the methods by area (`*-methods.ts`). Credential redaction: `ipc/redact.ts` |
| `packages/ui/src/ipc/types.ts` | Shared IPC types; it re-exports the per-area `ipc/*-types.ts` files and `ipc/errors.ts` |
| `packages/ui/src/store/index.ts` | `useNimbusStore` — Zustand v5 + `persist`; one slice per file in `slices/` |
| `packages/ui/src/store/partialize.ts` | `persistPartialize` — 6-key whitelist + 5-key forbidden deep-scrub |
| `packages/ui/src/providers/GatewayConnectionProvider.tsx` | `onConnectionState` mirror + first-run routing |
| `packages/ui/src/App.tsx` | `createBrowserRouter` — all UI routes |
| `packages/ui/src/pages/` | Route-level pages: `QuickQuery`, `Onboarding`, `Dashboard`, `HitlPopup`, `Settings/*` |
| `packages/ui/src/components/hitl/HitlPopupPage.tsx` | Head-of-queue consent dialog → `consent.respond` |
| `packages/ui/src/components/hitl/StructuredPreview.tsx`, `ConnectorWritePreview.tsx` (each with its folder) | XSS-safe preview of `consent.request` details; the preview of a connector write |
| `packages/ui/src/hooks/useIpcQuery.ts` | Typed polling hook (pauses on hidden / disconnected) |
| `packages/ui/src/hooks/useIpcSubscription.ts` | Typed Tauri event listener hook |
| `packages/ui/src/hooks/useConfirm.tsx` | Inline confirm dialog hook with typed-name confirmation |
| `packages/ui/src/store/slices/` | Per-domain Zustand slices (dashboard, hitl, settings, profile and others) |
| `packages/ui/src/ipc/connection-state.ts` | `onConnectionState` — listens for `gateway://connection-state`, then asks `gateway_connection_state` once for a late window |

## Desktop shell and distribution (Phase 9)

Design: `docs/architecture/desktop.md` § Desktop bundle and § Desktop supervisor and lifecycle. Rust files are under `packages/ui/src-tauri/src/`; each has `*_tests.rs` siblings.

| File | Purpose |
|---|---|
| `supervisor.rs`, `supervisor_run.rs`, `supervisor_cli.rs`, `supervisor_helpers.rs` | The gateway supervisor (slice 2): start/stop through the bundled CLI by absolute path, restart backoff, failed state, `diag.getVersion` check |
| `supervisor_update.rs` | `Event::UpdateStop` for self-update; `GatewayHealth::of` (`Own` / `Failing` / `Other`) for the rollback offer |
| `window_life.rs`, `autostart.rs`, `tray.rs` | Hide-on-close, `stop_on_exit`, start-at-login (`--hidden`), tray status line and Quit |
| `bridge_proof.rs`, `bridge_notifications.rs`, `ipc_proof.rs` | Bridge connect loop and the I62 key-file proof; `announce` + `gateway_connection_state`; `classify_notification`, `broadcast_global` |
| `first_launch.rs`, `cli_link*.rs` | macOS first launch (slice 3d): place the bundle, classify and relink `~/.local/bin/nimbus{,-gateway}`, take over a headless install |
| `first_launch_linux.rs`, `appimage_cli*.rs`, `appimage_link*.rs` | Linux AppImage (slice 3e): `--cli` runs the bundled CLI from a cache copy; `~/.local/bin` wrapper |
| `desktop_update.rs`, `desktop_update_run.rs` | Self-update (slice 4a): `tauri-plugin-updater`, channel guard, `update-state.json` rollback record |
| `desktop_rollback*.rs` | Rollback (slices 4c-2b, 4c-3): decide, move the index aside, restore the pre-migration backup, install N; `desktop_rollback_suggest.rs` offers it after two failures |
| `profile_switch.rs` | Profile switch applied by the shell (slice 5b, B1 S4-F8) |
| `data_import.rs` | `data_import_pick` / `data_import_run` — native-picker backup import (slice 5a, B1 S4-F6) |
| `bench_marks.rs` | `bench_paint` — `[desktop] first-paint` / `hitl-popup-paint` markers under `NIMBUS_BENCH=1` (slice 5c-2) |
| `sidecar.rs`, `gateway_endpoint.rs` | Bundled sidecar paths; the gateway's socket / pipe endpoint |
| `packages/ui/src-tauri/nsis/` | `installer-hooks.nsh`, `nimbus-install-helper.ps1` (+ `-lib.ps1`) — Windows install over headless (slice 3b) |
| `packages/ui/src-tauri/tauri.{windows,macos,linux}.conf.json` | Per-OS bundle configs (sidecars, resources, updater artifacts) |
| `scripts/desktop/stage-desktop-sidecars.ts` | `bun run desktop:stage` (`--dev`, `--verify`) — stage gateway/CLI/sidecars into `src-tauri/binaries/` |
| `scripts/desktop/linux-packaging.ts` | `/usr/local/bin` wrappers, channel markers, deb maintainer scripts / rpm scriptlets (slice 3c) |
| `scripts/desktop/repack-appimage.sh` | Restore the Bun binaries linuxdeploy's `patchelf` broke, repack the AppImage |
| `scripts/desktop/fetch-appimage-tools.sh` | Fetch linuxdeploy, its AppImage plugin and AppRun at pinned versions, check their SHA-256, and put them in Tauri's tool cache before `tauri build` (Phase 12) |
| `scripts/desktop/desktop-release-assets.ts`, `verify-updater-signature.ts`, `desktop-release-notes*.md` | Publish staging (`nimbus-desktop-*` names), updater `.sig` checks, release-note text |
| `scripts/desktop/{windows,macos,linux}-upgrade-smoke.*` | Upgrade-over-headless smokes run by the `desktop-*-upgrade-smoke.yml` workflows |
| `scripts/release/carry-desktop-manifest.ts`, `linux-repo-desktop.ts`, `desktop-channel-manifests.ts` | Carry `desktop-latest.json` forward; desktop deb/rpm into apt/dnf; Homebrew cask + winget manifests |
| `scripts/sign/sign-macos-bun.sh`, `sign-macos-app.sh`, `sign-macos-desktop.sh`, `macos-bun.entitlements` | macOS Developer ID signing + notarization (slice 7a; inert without the `APPLE_*` secrets) |
| `.github/workflows/release-desktop.yml` | Build the four desktop targets after each Release; `publish-desktop` attaches files + `desktop-latest.json` |
| `.github/workflows/publish-desktop-channels.yml`, `desktop-macos-signing-check.yml` | Cask + winget publish (slice 7c-1); dispatch-only Apple-secrets check |
| `packages/gateway/src/updater/desktop-migration-record.ts` | Writes `migration: { forVersion, fromSchema, backup, at }` into `update-state.json` for the rollback (slice 4c-2a) |
| `packages/gateway/src/index/migrations/schema-refusal.ts` | `ERR_INDEX_SCHEMA_NEWER` — an older gateway refuses a newer index (slice 3a) |
| `packages/cli/src/commands/desktop.ts` | `nimbus desktop` — find and start the installed app (slice 5c-1) |
| `docs/release/manual-smoke-desktop.md` | The owner's desktop smoke checklist (slice 6) |

## Audit + Structure Audit

| File | Purpose |
|---|---|
| `scripts/structure-audit/lib.ts` | Shared B3 helpers — `REPO_ROOT`, `stripComments`, `countAnyInSource`, `iterateSourceFiles` |
| `scripts/structure-audit/check-doc-references.ts` | Doc-ref drift audit (broken `[text](path)`, `#section` links and backtick path refs; link reading in `doc-links.ts`, headings in `doc-sections.ts`) over CLAUDE/GEMINI + all of `docs/` + the skills; `DOCS_EXCLUDED_PREFIXES` names the few docs that are out and why |
| `scripts/structure-audit/check-nimbus-invariants.ts` | Static-time complement to `security-invariants/` (I1 + vault-key allowlist + static rules D10–D61 — derive the range from the file, it has read low three times) |
| `scripts/structure-audit/check-openapi-drift.ts` | OpenAPI drift detector — `v1.yaml` vs `HTTP_ROUTES` |
| `docs/structure-audit/baseline.md` | Phase 1 baseline reference; per-dimension state + Phase 2 thresholds |

## Security Scan

| File | Purpose |
|---|---|
| `packages/gateway/src/security/secret-patterns.ts` | `SECRET_PATTERNS` (21 prefix-anchored) + `redactSecret` + `buildContextSnippet` |
| `packages/gateway/src/security/scan.ts` | `scanItemsForSecrets` — pure scanner over `Iterable<ScanItem>`; no I/O |
| `packages/gateway/src/ipc/security-rpc.ts` | `dispatchSecurityRpc` — `security.scan`; CLI-only (NOT Tauri, NOT LAN) |
| `packages/cli/src/commands/security.ts` | `nimbus security scan [--json]`; respects `NO_COLOR` + `isTTY` |
| `packages/gateway/test/e2e/scenarios/security-scan.e2e.test.ts` | Acceptance — AWS public example key in a `summary`-depth filesystem item |

## Customer-data guard (Phase 12 Wave 5, slices 1–3)

| File | Purpose |
|---|---|
| `packages/gateway/src/honeytoken/{decoy,match,report,service,store}.ts` | Honeytokens (I69): the fake values, the matcher every site calls, the sighting queue, plant/remove/ack, the V121 tables; `honeytoken-boot.ts` runs before the guard's boot, `http-check.ts` wraps the HTTP `fetch`, `plant-file.ts` holds the file rules |
| `packages/gateway/src/access/{sync,aws-iam,inventory,use-report,store,read,unused}.ts` | The `aws_access` sync (I72): the run, the four AWS reads (D58), what IAM grants, one use report, the only writer, the reader, and the rules for "unused" |
| `packages/gateway/src/agents/access-review.ts`, `agents/_lib/access-review-{types,queries,disclosures}.ts`, `agents/_lib/render/access-review.ts`, `access/watch.ts` | The `nimbus access unused` brief (I72) and the one notification a day about newly unused permissions |
| `packages/gateway/src/access/{draft,draft-plan}.ts`, `access/terraform/*.ts`, `engine/access-{read,draft-executor}.ts`, `platform/access-draft-slot.ts`, `ipc/access-rpc.ts`, `packages/cli/src/commands/access-draft.ts` | `nimbus access draft` (I72 (f)): the plan and its words, the Terraform reader and editor, the read's one allowed input, the two executors, the IPC door |
| `packages/gateway/src/connectors/{okta-sync,okta-events,okta-org}.ts`, `identity-events/store.ts`, `index/identity-event-v124-sql.ts` | The Okta System Log sync (I73): which events are read and what is kept of one, the address check, the only writer of `identity_event`, the erasure |
| `packages/gateway/src/agents/security-incident.ts`, `agents/_lib/security-incident-{types,ref,indicators,services,queries,disclosures}.ts`, `agents/_lib/render/security-incident.ts`, `ipc/agents-rpc/{handlers,params}-security-incident.ts`, `packages/cli/src/commands/incident-security.ts` | The `nimbus incident security <id>` brief (Phase 12 Wave 3), the one reader of `identity_event` |
| `packages/gateway/src/connectors/{firehydrant-sync,firehydrant-incident-mapping}.ts`, `connectors/connector-writes/security-response.ts` | The FireHydrant incident sync (`response_incident` items) and the four incident writes (Okta suspend and unsuspend, FireHydrant resolve and close) |
| `packages/gateway/src/iam-policy/canonical.ts` | One form and one hash for an IAM policy document |
| `packages/gateway/src/supplychain/{sync,github-steps,registry-step,fetch,store}.ts` | The `supply_chain` sync (I70): the run, the steps at GitHub, npm and PyPI, the only way out (D56), the only writer of the V122 tables; `platform/assemble/supply-chain-boot.ts` registers it, `config/supply-chain-toml.ts` reads `[supply_chain]` |
| `packages/gateway/src/agents/supply-chain.ts`, `agents/_lib/supply-chain-{types,target,rows,changes,queries,disclosures}.ts`, `agents/_lib/render/supply-chain.ts`, `supplychain/license-rule.ts`, `ipc/agents-rpc/{handlers,params}-supply-chain.ts`, `packages/cli/src/commands/supply-chain.ts` | `nimbus supply-chain <target>` (I70): the brief over the V122 tables, and how a license is judged |
| `packages/gateway/src/sigstore/{verify-attestation,can-verify}.ts` | The one offline Sigstore check (I70, and I51 through `extensions/registry/provenance-verify.ts`) and whether this build can do it |
| `packages/gateway/src/ipc/honeytoken-rpc.ts`, `packages/cli/src/commands/honeytoken.ts` | `honeytoken.*` (proven `cli`/`ui` connections only) and `nimbus honeytoken` |
| `packages/gateway/src/guard/{extract,guard-hash,guard-salt}.ts` | Candidate extraction, the salted BLAKE3 fingerprint, the Vault salt |
| `packages/gateway/src/guard/{own-domains,customer-mark}.ts` | Who is the owner; which item is a customer's |
| `packages/gateway/src/guard/fingerprints.ts` | `refreshItemFingerprints`, `writeItemFingerprints`, the delete helpers, `markGuardStale` |
| `packages/gateway/src/guard/guard-boot.ts` | `bootGuardContext` (context + boot rebuild), `guard-context.ts` holds it |
| `packages/gateway/src/guard/guard-rebuild.ts` | `rebuildGuardFingerprints`, `guardNeedsRebuild`, `guardStatus`, `guardSaltId` |
| `packages/gateway/src/index/guard-v119-sql.ts` | V119 tables |
| `packages/gateway/src/ipc/guard-rpc.ts` (+ `ipc/server/dispatchers/guard-rpcs.ts`) | `guard.status` (owner read kinds) / `guard.rebuild` + `guard.rebuildCancel` (owner write kinds, single-flight job) / `guard.reveal` (human-only typed HITL), `guard.revealList`, `guard.revealRevoke` (owner write kinds) |
| `packages/gateway/src/ipc/guard-commit-rpc.ts` (+ `ipc/guard-commit-state.ts`, the checks and key sets; `ipc/guard-commit-lines.ts`, joining consecutive added lines) | the commit check: `guard.checkStaged`, `guard.consumeAllow`, `guard.allowCommit` (`guard.allow`, human-only typed HITL) (owner write kinds), `guard.show` (owner read kinds) |
| `packages/gateway/src/guard/{match,mask,mask-json}.ts` | `matchText` / `lookupFingerprints`; `maskForAgent` (I67: stand-ins for customer emails, phones, names) and the JSON tree it walks |
| `packages/gateway/src/guard/{guard-freshness,guard-meta-generation}.ts` | `guardIsOutOfDate` (cached; out of date masks every email, phone and whole-value name) |
| `packages/gateway/src/guard/mask-boundaries.ts` | `maskOutbound` (IPC, set per session in `ipc/server/server.ts` `attachSession`, applied in `ipc/session.ts` `writeOutbound`), `maskHttpResponse` (`ipc/http-server.ts` `fetch`) |
| `packages/gateway/src/guard/mail-escalation.ts` | `checkGuardMail`: a mail send or draft that holds customer data from a record not every recipient is in needs the typed `send customer data` (called in `engine/executor.ts` `resolveHitlApproval`) |
| `packages/gateway/src/guard/{stand-in-format,stand-ins}.ts` | `STAND_IN_RE` + `formatStandIn` (leaf); `containsStandIn` + `STAND_IN_REFUSAL` (executor `runGateChecks`, `modelWriteRefusal`) |
| `packages/gateway/src/guard/{guard-confirm,guard-actions}.ts` | `guard.reveal`'s and `guard.allow`'s typed text (leaf, executor imports it); `runGuardApproval` (dispatcher only) |
| `packages/cli/src/commands/guard.ts` | `nimbus guard status\|rebuild\|reveal [--json]`; dispatches the slice 3 subcommands |
| `packages/cli/src/commands/guard-hook.ts` | `nimbus guard install\|uninstall`: the pre-commit hook text (`GUARD_HOOK_SCRIPT`), the chained hook, the `core.hooksPath` refusal |
| `packages/cli/src/commands/guard-staged.ts` | `nimbus guard check-staged\|allow\|show`: the fail-closed check flow, the allow and show replies |
| `packages/cli/src/commands/guard-diff.ts` | The staged-diff reader (`--text`, added lines, `+++` paths checked against `--name-only -z`, merge parents) and the chunker (serialized budget, overlapping pieces, run-aware cuts) |

## `nimbus panic` (Phase 12 Wave 5)

| File | Purpose |
|---|---|
| `packages/gateway/src/panic/panic-run.ts` | `runPanic` — the fixed step order, revoke first then audit (`panic.<step>`, `panic.run`), `panicAuditFor` |
| `packages/gateway/src/panic/panic-steps.ts` | `buildPanicSteps` — the eight steps and their restore lines |
| `packages/gateway/src/panic/panic-inventory.ts` | `buildPanicInventory` (the `panic.plan` card, read-only), `PANIC_HTTP_BEARER_KEYS`, `peerFingerprint` |
| `packages/gateway/src/panic/panic-keys.ts` | Identity-key and signing-key rotation |
| `packages/gateway/src/panic/panic-rotation-table.ts` | Verified provider rotate-at pages, generic text otherwise |
| `packages/gateway/src/panic/panic-latch.ts` (+ `platform/assemble/panic-latch-boot.ts`) | `PanicLatch` — the one in-memory latch LAN, mDNS, ChatOps and the outbound LAN client obey |
| `packages/gateway/src/ipc/panic-rpc.ts` (+ `ipc/server/dispatchers/panic-rpcs.ts`) | `panic.plan` / `panic.run` (owner-write kinds, single-flight) and the `team.revokePeer` route |
| `packages/gateway/src/ipc/team-revoke-peer-rpc.ts` | `team.revokePeer` — one peer's grants, team-vault grants, delegations and pairing, one transaction |
| `packages/gateway/src/ipc/policy-freeze-rpc.ts` (+ `index/policy-freeze-v118-sql.ts`) | `policy.freeze` — V118 `policy_anchor_pin.frozen` |
| `packages/cli/src/commands/{panic,panic-render}.ts` | `nimbus panic [--plan] [--json] [--out <file> [--force]] [--yes]` |
| `packages/cli/src/commands/team-revoke-peer.ts` | `nimbus team revoke-peer <fingerprint\|name> [--yes]` (routed by `team-entry.ts`) |
| `packages/cli/src/commands/policy.ts` | `nimbus policy … freeze [--yes]` |
| `packages/gateway/test/e2e/panic.e2e.test.ts` | Acceptance — real gateway + real CLI: plan equals run, doors closed, audit rows, no secret in output |

## Phase 6 — Team, Federation & Share

| File | Purpose |
|---|---|
| `packages/gateway/src/federation/query-gate.ts` | `answerFederatedQuery` — invariant `I17`/`D13` leak-proof federated read gate |
| `packages/gateway/src/federation/invoke-gate.ts` | `answerFederatedInvoke` — invariants `I19`/`I22`/`I26` team-tool peer gate: write and code-execution refusals, the org policy's connector allowlist |
| `packages/gateway/src/federation/preflight-gate.ts` | `I24`/`D18` federated action-request preflight (LOCAL owner HITL, sandboxed) |
| `packages/gateway/src/identity/verifier.ts` | `isOperatorValid` — invariant `I18`/`D14` sole IdP-token validation site |
| `packages/gateway/src/teamvault/team-tool-invoke.ts` | `I19`/`D15` ephemeral team-credentialed connector |
| `packages/gateway/src/policy/policy-gate.ts` | `EnforcedPolicy` resolution — invariant `I22`/`D16` (tighten-only, fail-closed) |
| `packages/gateway/src/chatops/reply-dispatcher.ts` | Operational ChatOps posts — invariant `I23`/`D17` server-derived `ReplyTarget` |
| `packages/gateway/src/engine/quorum/quorum-coordinator.ts` | Quorum HITL — invariant `I21` (DISTINCT authed peers, deny aborts) |
| `packages/gateway/src/tribal/tribal-write-gate.ts` | Tribal-knowledge KB capture — invariant `I25`/`D19` config-pinned destination |
| `packages/gateway/src/ipc/approvals-rpc.ts` (+ `humanOnlyConsent` in `ipc/consent.ts`, CLI `packages/cli/src/commands/approvals.ts`) | The owner's queue of MCP-agent action proposals and the one-step human-only approval — `approvals.list|get|approve|decline`, reaches the act door only through `acceptCapture` (I28, static D32(b)/(c) two RPC modules) |
| `packages/gateway/src/connectors/connector-writes/model-tool-pins.ts` + `connectors/user-mcp-model-source.ts` | The pinned tool definitions of `--model` user MCP servers and the agent's owner-code tool source (I42) |
| `packages/gateway/src/connectors/connector-writes/{door-approval-store,definition-hash,agent-door}.ts` (+ `ipc/connector-rpc-handlers/agent-writes.ts` and `agent-writes-user-mcp.ts` for `mcp_*` servers, `engine/user-mcp-call-block.ts` for the per-call server block, CLI `connector writes ... --door agent`) | The owner's approval list for outside agents (Phase 28 AD3a-1, V97; enforced since AD3a-2a, I58): the only module that names `connector_write_door_approval` (static D49(b)), the SHA-256 of a listed tool definition, the routing and approvable-rows facts, the `agentOffered` predicate, and the enable and status handler. `agent-door-runtime.ts` is the door the capture gate and the act wiring are injected with (`verdict`, `refusal`, `verifyDefinition`, `acceptedTypes`; in its folder `describe.ts` holds what an agent is told and `user-mcp-definition.ts` the check of a user server's tool), `agent-door-definition.ts` the one place a changed definition is marked and audited, `listed-support.ts` the listing helpers both doors share, and `engine/door-rejection.ts` the fixed codes of a rejected action |
| `packages/gateway/src/share/share-gate.ts` | `createShare` — invariant `I27`/`D21` sole outbound-share chokepoint (see `nimbus-share-virality` skill) |
| `packages/gateway/src/share/share-fetch.ts`, `packages/gateway/src/egress/share-egress.ts`, `scripts/structure-audit/invariants/share-egress.ts` | The share feature's only way to a web address / the `share` class's sole appender (I29) / static D22 (share) |
| `packages/gateway/src/util/read-body-capped.ts` | Reads a response body up to a byte limit, `null` over it |
| `packages/gateway/src/egress/egress-ledger.ts` | `appendEgressEntry` + `EgressSink` — invariant `I29`/`D22` egress-ledger append before `connectors.dispatch` (see `nimbus-egress` skill) |
| `packages/gateway/src/egress/{egress-record,egress-verify,egress-prune,egress-sign}.ts` | Entry builder (`serviceOf` destination) / BLAKE3-chain verify (timing-safe, I10) / HITL-gated prune tombstone / Vault-reused receipt sign |
| `packages/gateway/src/egress/{egress-coverage,egress-boot-marker,egress-source-type}.ts` | `THIS_BINARY_COVERAGE` (the machine-readable claim) / per-process boot marker hashed into `source_id` / the closed `source_type` union (each member's reason is in the file's header) |
| `packages/gateway/src/egress/agent-brief-egress.ts` | `recordAgentBriefEgress` — the agent-brief ledger append for BOTH external transports, MCP-originated and verified-local-HTTP (I29 / D22 rules (c)+(d)); its ONLY caller is `ipc/agents-rpc.ts` `dispatchAgentsRpc` |
| `packages/gateway/src/egress/egress-bearing-kinds.ts` | `EGRESS_BEARING_CLIENT_KINDS` — the TOTAL `ClientKind` → `source_type` map that decides whether a caller's brief is ledgered |
| `packages/gateway/src/agent-runs/agent-run-store.ts` | `AgentRunController` — in-memory HTTP agent runs; reservation-based admission, lazy expiry, 410-vs-404 tombstones |
| `packages/gateway/src/agent-runs/agent-http-invoke.ts` | `buildAgentHttpInvoker` — the HTTP entry point into `agents.*`; reaches them via `dispatchAgentsRpc`, never an emitter (D22 rule (d)) |
| `packages/gateway/src/ipc/egress-rpc.ts` | `egress.{head,list,verify,proveWindow,prune}` — 4 renderer-exposed reads + CLI-only HITL-gated prune |
| `packages/cli/src/commands/prove.ts` | `nimbus prove "<query>"` + `nimbus egress [verify\|prune]` CLI |
| `packages/gateway/src/index/egress-ledger-v44-sql.ts` | V44 `egress_ledger` migration SQL |
| `packages/gateway/src/exec/exec-gate.ts` | `runExecution` — invariant `I33`/`D23` sole sandboxed-code-execution path (config + policy refusal BEFORE consent, `canConfine(policy)`, read-once body, `network: []` by construction) |
| `packages/gateway/src/computer-use/cu-gate.ts` | `runAction` / `openSession` — invariant `I35`/`D26` computer-use chokepoint; branch count IS the ordered gate sequence, so refactor by PHASE, never suppress; supporting modules (types, lane preparation, live sessions, audit mapping) in `computer-use/cu-gate/`, and both `performActuation` calls stay in `cu-gate.ts` |
| `packages/gateway/src/computer-use/cu-lanes/*` | The `browser` (raw CDP, no dependency) and `terminal` (pipe-backed shell) lane drivers — `D26(b)`/`D26(c)`; the browser lane is confined by Chromium's own sandbox, NOT `SandboxRunner` |
| `packages/gateway/src/multimodal/media-gate.ts` | `understandArtifact` — invariant `I37`/`D27` local-vs-remote decision; locality DERIVED from `provider.isLocal` (`I34`), never a caller flag |
| `packages/gateway/src/multimodal/media-grant-store.ts` | `createGrant` / `hasActiveGrant` — the SOLE writer of the V59 `media_grant` table (`D27(b)`); REFUSES an `av`-modality row, which is one of the two mechanisms keeping audio/video local |
| `packages/gateway/src/multimodal/build-media-pass-deps.ts` | The one wiring site allowed to name `createRemoteVlm` (`D27(a)`) and `createOllamaVlm` (`D22(g)`), each inside a `wrapLedgeredVlm(...)` argument list |
| `packages/gateway/src/egress/vlm-egress.ts` | `wrapLedgeredVlm` — the `model`-class appender over `VlmProvider.describe` (`D22(g)`); `payload_summary` = model name + image byte COUNT, never the prompt or the bytes |
| `packages/gateway/src/index/{computer-use-v57-sql,media-pass-v58-sql,media-grant-v59-sql}.ts` | V57 `cu_session`/`cu_action`, V58 `media_pass_cursor`, V59 `media_grant` migration SQL |
| `packages/cli/src/commands/{exec,computer,media-cmd,media-grants-cmd}.ts` | `nimbus exec` / `nimbus computer` / `nimbus media understand` / `nimbus media allow-remote`+`grants` CLI |
| `packages/gateway/src/ipc/{exec-rpc,computer-rpc,media-rpc,fleet-rpc}.ts` | `exec.*` / `computer.*` / `media.*` / `fleet.*` — all four LAN-forbidden (`I5`) and absent from the Tauri allowlist (`I7`), except `fleet.briefs`/`fleet.show` |
| `packages/gateway/src/platform/notifications/` (`notifications-runtime.ts`, `os-notifications.ts`, `{win32,darwin,linux}.ts`) + `config/notifications-toml.ts` + `util/approval-pending.ts` | OS notifications (pre-S3 E): per-OS toast backends via `spawnCapture`, `[notifications]` (default on; `content = "title_only"`), 5/60 s rate limit + summary, the fixed-text consent hop; `createUnimplementedNotifications` (`platform/assemble/stubs.ts`) is only the fallback now (demo, unsupported platform, invalid config) |
| `packages/gateway/src/platform/host-activity.ts` + `host-activity/{win32,darwin,linux}.ts` | `HostActivity.probe()` → `{power, idleMs, source}`; **Linux never measures idle** (power only, `source: "power_only"`) |
| `packages/gateway/src/fleet/fleet-admission.ts` | `admitFleetRun` — blocks on `battery`, deliberately does NOT require `ac` (a desktop/VM answers `unknown`) |
| `packages/gateway/src/fleet/fleet-scheduler.ts` | `FleetScheduler` — 60 s tick, single-flight `inFlight` guard over every entry path, per-job interval + exponential backoff; the walk over a run's jobs, yielding between them, is `fleet-scheduler/job-walk.ts` |
| `packages/gateway/src/fleet/fleet-invoker.ts` | Dispatches a job via `dispatchAgentsRpc` under the `fleet` `ClientKind` (`D28`) and awaits the completion NOTIFICATION, not the call |
| `packages/gateway/src/fleet/fleet-synthesis-router.ts` | `wrapFleetSynthesisRouter` — invariant `I38`; guards BOTH `resolveForSynthesis` and `generateMarkdown`, locality DERIVED from `provider.isLocal` (`I34`) |
| `packages/gateway/src/fleet/fleet-store.ts` | The V60 tables' sole accessor; `expires_at` is filtered on the READ path, not only by the prune |
| `packages/gateway/src/index/fleet-v60-sql.ts` | V60 `fleet_job_state` / `fleet_run` / `fleet_brief` migration SQL |
| `packages/cli/src/commands/fleet.ts` | `nimbus fleet status\|list\|briefs\|show\|run\|digest` + its own exit-code vocabulary (`FLEET_EXIT_CODES`, `fleet/exit-codes.ts`) |
| `packages/gateway/src/fleet/fleet-digest.ts` | The change digest: one outcome per job here, pair classification and `compareSummaries` in `fleet-digest/compare.ts`, sweep jobs in `fleet-digest/sweep-digest.ts`, and the Markdown renderer in `fleet-digest/render.ts` (`mdSafe` neutralises pipes/newlines from indexed titles) |
| `packages/gateway/src/fleet/fleet-digest-extractors.ts` | `FLEET_DIGEST_EXTRACTORS`, the per-agent extractors in `fleet-digest-extractors/{ranked,stats,activity}.ts` (fourteen as of 2026-10-03: eleven at ship, then `changelog`, `standup` and `oncall`), total over `EligibleAgentMethod` — one more eligible agent is a compile error until its extractor exists |
| `packages/gateway/src/ipc/agents-rpc.ts` `FLEET_ELIGIBILITY` | TOTAL over the served `agents.*` methods — `negotiate` is `deferred`, NOT eligible; `preflight`/`premortem` are excluded for side effects and `whyPeek` for its synchronous shape |
| `packages/gateway/src/agents/_lib/tour-plan.ts` | `buildTourPlan` — orders the six selectors by `TOUR_PRIORITY`, slices to `steps`, renders each `command` from the SAME kind+args it runs (never drifts) |
| `packages/gateway/src/agents/_lib/tour-selectors.ts` | `TOUR_SELECTORS` — one per `TourStepKind`, each asking "is there something in THIS index worth showing?"; lives under `agents/_lib/` (not `agents/wow.ts`) because `D22(d)` forbids importing an `agents/<name>.ts` emitter or sibling query module from outside `ipc/agents-rpc.ts` |
| `packages/gateway/src/agents/_lib/tour-types.ts` | `TourPlan`/`TourStep`/`TourSkip` wire shapes + `TOUR_STEPS_MIN`/`MAX`/`DEFAULT` (1/6/3) |
| `packages/gateway/src/ipc/tour-rpc.ts` | `tour.plan` — CLI-only, `FORBIDDEN_OVER_LAN` (`I5`), absent from the Tauri allowlist (`I7`) |
| `packages/gateway/src/locality/listener-registry.ts` | `registerListener`/`processListeners` — the live registry every real listen site probes into; static rule `D31` requires each to name a `registerListener(` call; `mdns` registers by hand (library-opened socket, invisible to the text scan) |
| `packages/gateway/src/locality/locality-report.ts` | `buildLocalityReport` — pure over injected deps (`db`/`dbPath`/`registry`/`nowMs`), never calls `Date.now()` itself; sums the main SQLite file + `-wal`/`-shm` so a busy WAL-mode database is never under-reported |
| `packages/gateway/src/ipc/locality-rpc.ts` | `locality.report` — CLI-only, `FORBIDDEN_OVER_LAN` (`I5`), absent from the Tauri allowlist (`I7`) |
| `packages/cli/src/commands/wow.ts` | `nimbus wow [--steps 1..6] [--no-proof] [--json]` — refuses (never clamps) `--steps` outside range; the proof window is `{since: plan.t0, until: locality.t1}`, both gateway-clock values |
| `packages/cli/src/lib/{run-tour,locality-panel}.ts` | `runTour` (per-step header + result, one `CliExit` swallowed per step) / `renderLocalityPanel` (the closing honesty panel, structural mirrors of the gateway wire shapes since the CLI cannot import gateway source) |

## Top-level docs

| File | Purpose |
|---|---|
| `docs/architecture.md` | Index of the subsystem design, one page per subsystem in `docs/architecture/` — read the page before modifying its subsystem |
| `docs/roadmap.md` | Build order and status; one page per phase in `docs/roadmap/` with acceptance criteria and what was delivered |
| `docs/SECURITY-INVARIANTS.md` | I1–I75 rationale + anti-patterns + audit cross-references |
| `docs/release/manual-smoke-headless.md` | Reusable manual smoke checklist; per-platform results matrix |
| `docs/cli/use-in-ci.md` | CI integration examples (GitHub Actions, GitLab, Jenkins) using `nimbus query --json` |
| `docs/templates/nimbus-pre-commit.sh` | Bash pre-commit template — `nimbus diag` reachability + incident/CI gates |
| `docs/cli/pre-commit.md` | Pre-commit hook docs — install, env-var knobs, exit codes |
