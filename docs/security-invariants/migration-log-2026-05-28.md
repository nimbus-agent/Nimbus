# Migration log (2026-05-28)

Part of [Nimbus Security Invariants](../SECURITY-INVARIANTS.md).

Reverse-lookup table for inline comments migrated from source files during the 2026-05-28 cleanup pass. Comments remain in source files until Pass 3 strips them. Each row maps the original comment location to the invariant it supports and a one-line summary.

| Source location | Invariant | Summary |
|---|---|---|
| `packages/cli/src/commands/data.ts:36` | I2 | HITL requirement for data-delete operations routed through executor |
| `packages/cli/src/lib/interactive-ipc-handlers.test.ts:5` | I2 | Test confirms HITL channel fires before destructive operations |
| `packages/cli/src/lib/interactive-ipc-handlers.ts:35` | I2 | Interactive HITL handler must not bypass executor gate |
| `packages/gateway/src/automation/workflow-hitl-preview.ts:2` | I2 | Workflow HITL preview redacts payload before display |
| `packages/gateway/src/connectors/registry.ts:50` | I2 | Per-connector dispatch table: action.type → mcpToolId mapping header |
| `packages/gateway/src/connectors/registry.ts:54` | I2 | Google Drive write tool mappings (file.create, file.delete, file.move, file.rename) |
| `packages/gateway/src/connectors/registry.ts:57` | I2 | Gmail write tool mappings (email.send, email.draft.send, email.draft.create) |
| `packages/gateway/src/connectors/registry.ts:60` | I2 | OneDrive write tool mappings (onedrive.delete, onedrive.move) |
| `packages/gateway/src/connectors/registry.ts:63` | I2 | Outlook write tool mappings (email.send, calendar.event.create/delete) |
| `packages/gateway/src/connectors/registry.ts:68` | I2 | GitHub write tool mappings (repo.pr.merge, repo.pr.close, repo.branch.delete, repo.tag.create, repo.commit.push) |
| `packages/gateway/src/connectors/registry.ts:72` | I2 | GitLab write tool mappings (repo.pr.merge, gitlab.pipeline.retry/cancel) |
| `packages/gateway/src/connectors/registry.ts:74` | I2 | Bitbucket write tool mapping (repo.pr.merge → bitbucket_bitbucket_pr_merge) |
| `packages/gateway/src/connectors/registry.ts:77` | I2 | Slack write tool mappings (slack.message.post, slack_slack_message_post_dm) |
| `packages/gateway/src/connectors/registry.ts:80` | I2 | Teams write tool mappings (teams.message.post, teams.message.postChat) |
| `packages/gateway/src/connectors/registry.ts:84` | I2 | Linear write tool mappings (linear.issue.create/update, linear.comment.create) |
| `packages/gateway/src/connectors/registry.ts:86` | I2 | Obsidian write tool mapping (obsidian.note.append → obsidian_obsidian_append_to_daily_note) |
| `packages/gateway/src/connectors/registry.ts:89` | I2 | Jira write tool mappings (jira.issue.create/update, jira.comment.add) |
| `packages/gateway/src/connectors/registry.ts:93` | I2 | Notion write tool mappings (notion.page.create/update, notion.block.append, notion.comment.create) |
| `packages/gateway/src/connectors/registry.ts:97` | I2 | Confluence write tool mappings (confluence.page.create/update, confluence.comment.add) |
| `packages/gateway/src/connectors/registry.ts:100` | I2 | Jenkins write tool mappings (jenkins.build.trigger/abort) |
| `packages/gateway/src/connectors/registry.ts:103` | I2 | GitHub Actions write tool mappings (github_actions.run.trigger/cancel) |
| `packages/gateway/src/connectors/registry.ts:106` | I2 | CircleCI write tool mappings (circleci.pipeline.trigger, circleci.job.cancel) |
| `packages/gateway/src/connectors/registry.ts:110` | I2 | PagerDuty write tool mappings (pagerduty.incident.acknowledge/resolve/escalate) |
| `packages/gateway/src/connectors/registry.ts:114` | I2 | Kubernetes write tool mappings (kubernetes.rollout.restart, kubernetes.pod.delete, kubernetes.deployment.scale) |
| `packages/gateway/src/connectors/registry.ts:117` | I2 | AWS write tool mappings (aws.ecs.service.update, aws.lambda.invoke, aws.ec2.instance.stop/start) |
| `packages/gateway/src/automation/workflow-hitl-preview.ts:60` | I2 | Azure write tool mappings (azure.app_service.restart, azure.aks.node_pool.scale) |
| `packages/gateway/src/automation/workflow-hitl-preview.ts:68` | I2 | GCP write tool mappings (gcp.cloud_run.deploy, gcp.gke.workload.restart) |
| `packages/gateway/src/engine/agent.ts:80` | I11 | wrapToolForLlm wiring site — first I11 production caller in agent.ts |
| `packages/gateway/src/engine/audit-payload-safety.test.ts:14` | I4 | Test verifies no audit row written with hitlStatus approved outside consent round-trip |
| `packages/gateway/src/engine/executor.ts:16` | I2 | HITL_REQUIRED_BACKING is module-private immutable set |
| `packages/gateway/src/engine/executor.ts:17` | I2 | Source of truth reference to architecture.md §HITL Consent Gate |
| `packages/gateway/src/engine/tool-output-envelope.ts:6` | I11 | S8-F3/chain-C4 citation; envelope applied at LLM boundary only, not planner path |
| `packages/gateway/src/extensions/auto-update-permissions-diff.ts:16` | I2 | Auto-update permissions diff requires HITL for permission scope expansion |
| `packages/gateway/src/extensions/auto-update-types.ts:40` | I2 | extension.autoUpdate action type added to HITL_REQUIRED_BACKING |
| `packages/gateway/src/extensions/auto-update-types.ts:47` | I2 | extension.downgrade action type added to HITL_REQUIRED_BACKING |
| `packages/registry-format/src/permissions-validator.ts:29` | I2 | Permissions validator gates any extension that requests write capabilities |
| `packages/gateway/src/gateway-main.ts:166` | I2 | Gateway entrypoint confirms HITL_REQUIRED is wired before first IPC request — everything above `ipc.start()` is the wiring |
| `packages/gateway/src/ipc/consent.ts:29` | I4 | consent.respond is the only IPC handler that supplies approved status |
| `packages/gateway/src/ipc/data-rpc.ts:23` | I4 | data.delete routes through ToolExecutor; hitlStatus set by gate only |
| `packages/gateway/src/ipc/reindex-rpc.test.ts:56` | I5 | connector.reindex listed in FORBIDDEN_OVER_LAN |
| `packages/gateway/src/ipc/reindex-rpc.ts:8` | I5 | connector.reindex is FORBIDDEN_OVER_LAN (I5) |
| `packages/gateway/src/ipc/server/inline-handlers.ts:439` | I4 | consent.respond handler (`rpcConsentRespond`, dispatched from `server.ts`) is the sole production hitlStatus supplier |
| `packages/gateway/src/ipc/server/vault-dispatch.ts:22` | I4 | vault dispatch does not set hitlStatus; routes through executor |
| `packages/gateway/src/ipc/server/vault-dispatch.ts:101` | I4 | vault dispatch confirmed non-HITL; hitlStatus: not_required |
| `packages/gateway/src/security-invariants/i10-constant-time-compare.test.ts` (`describe("I10 …")`) | I10 | Test asserts constantTimeStringEqual canonical source is util/timing-safe-compare.ts |
| `packages/gateway/src/watcher/anomaly-detector.ts:2` | I2 | Anomaly detector is read-only; no HITL actions fired from watcher path |
| `packages/gateway/test/e2e/scenarios/hitl-write-ops.test.ts:17` | I2 | E2E test confirms HITL gate fires for file write operations |
| `packages/gateway/test/e2e/scenarios/hitl-write-ops.test.ts:34` | I2 | E2E test confirms rejected actions mark dependent sub-tasks as skipped |
| `packages/gateway/src/engine/executor.ts` | I2 | Connector write tools rely on the executor's HITL gate; no per-connector guard. This replaced 27 per-connector rows citing `packages/mcp-connectors/<id>/src/server.ts`, which moved to nimbus-agent/nimbus-mcp-servers. The claim was always about THIS site — each row attested that a connector adds no gate of its own, which is a property of the executor, not of 27 files. The counterpart guarantee, that no connector mutates without routing through the consent kit, is enforced in that repository by its `audit:connector-consent` gate. |
| `packages/ui/src/components/hitl/StructuredPreview.tsx:6` | I2 | StructuredPreview component renders HITL consent payload safely (XSS-protected) |
| `packages/ui/src-tauri/src/gateway_bridge.rs` | I7 | NO_TIMEOUT_METHODS sub-list (connector.auth, data.delete, data.export, identity.login, llm.pullModel, migration.accept, pack.install, workflow.run) and size assertion |
| `packages/cli/src/commands/deploy-annotate.ts:14` | I13 | nimbus deploy annotate is the only CLI command that uses the HTTP write surface (not IPC) |
| `packages/gateway/src/agents/_lib/synthesize.ts:42` | I11 | Synthesis layer receives already-wrapped tool results; must not re-wrap |
| `packages/gateway/src/automation/extension-store.ts:40` | I14 | Extension auto-update state writes go through dbRun (I14 compliant) |
| `packages/gateway/src/connectors/lazy-mesh/connector-spawns.ts:29` | I15 | wrap() helper routes first-party ServerSpecs through wrapServerSpec for I15 compliance |
| `packages/gateway/src/connectors/lazy-mesh/connector-spawns.ts:32` | I15 | Every servers: { id: spec } literal in connector-spawns.ts routes through wrap() |
| `packages/gateway/src/connectors/lazy-mesh/connector-spawns.ts` | I15 | ctx.sandboxCwd thread-through is load-bearing; dropping it leaves phase-3 servers unwrapped |
| `packages/gateway/src/connectors/lazy-mesh/connector-spawns.ts` | I15 | buildPhase3Servers returns already-sandboxed specs; ctx.sandboxCwd regression fails I15 test |
| `packages/gateway/src/connectors/lazy-mesh/connector-spawns.ts` | I15 | Additional spawn site in connector-spawns.ts routes through wrapServerSpec |
| `packages/gateway/src/connectors/lazy-mesh/connector-spawns.ts` | I15 | Additional spawn site in connector-spawns.ts routes through wrapServerSpec |
| `packages/gateway/src/connectors/lazy-mesh/first-party-manifests.ts:10` | I15 | FIRST_PARTY_MANIFESTS is the static per-service sandbox permission registry |
| `packages/gateway/src/connectors/lazy-mesh/first-party-manifests.ts:12` | I15 | manifestForFirstParty(serviceId) resolves sandbox manifest at spawn time |
| `packages/gateway/src/connectors/lazy-mesh/mesh.test.ts:191` | I15 | mesh.test.ts verifies I15 wiring for mesh.ts spawn sites |
| `packages/gateway/src/connectors/lazy-mesh/mesh.test.ts:248` | I15 | mesh.test.ts verifies wrapServerSpec import in mesh.ts |
| `packages/gateway/src/connectors/lazy-mesh/mesh.test.ts:396` | I15 | mesh.test.ts verifies sandbox wrapper env vars are correctly set |
| `packages/gateway/src/connectors/lazy-mesh/mesh.ts:89` | I15 | mesh.ts spawn site routes through wrapServerSpec |
| `packages/gateway/src/connectors/lazy-mesh/phase3-config.test.ts:12` | I15 | phase3-config.test.ts verifies I15 wiring for phase3-config.ts spawn sites |
| `scripts/structure-audit/check-nimbus-invariants.ts` | I15 | Every Phase-3 spawn site routes through the file-local `wrap()` delegation, enforced PER SITE by static rule D10 rather than by this table. This replaced nine rows citing `lazy-mesh/phase3-config.ts:<line>`. Seven of them were already pointing at non-comment lines before that file was split into `phase3-<group>.ts` modules - `:424` read `sandboxCwd: string,` while claiming to attest the Azure spawn site, which was at `:209`. `audit:doc-refs` checks only that a cited line is in range, so the drift stayed invisible until the split pushed the numbers past EOF. A hand-maintained list of line numbers cannot track a file that changes every time a connector lands; D10 can, and fails the build when a site stops delegating. |
| `packages/gateway/src/connectors/lazy-mesh/slot.ts:27` | I15 | MeshSpawnContext.sandboxCwd is the working-directory anchor for every I15-wrapped spawn |
| `packages/gateway/src/connectors/lazy-mesh/user-mcp.ts:15` | I15 | user-mcp.ts spawn site routes through wrapServerSpec |
| `packages/gateway/src/connectors/lazy-mesh/user-mcp.ts:76` | I15 | user-mcp ensureUserMcpClient uses wrapServerSpec for user-installed MCP servers |
| `packages/gateway/src/connectors/lazy-mesh/wrap-server-spec.ts:6` | I15 | Module docblock: every connector ServerSpec passes through here, so the sandbox is not optional |
| `packages/gateway/src/connectors/lazy-mesh/wrap-server-spec.ts:15` | I15 | The wrapper runs as the `__nimbus-sandbox` role of the gateway executable itself — a compiled binary has no `sandbox-wrapper.ts` path to spawn |
| `packages/gateway/src/connectors/lazy-mesh/wrap-server-spec.ts:21` | I15 | Env contract: NIMBUS_SANDBOX_POLICY_JSON and NIMBUS_SANDBOX_CWD are consumed and stripped by wrapper |
| `packages/gateway/src/deployment/types.ts:5` | I13 | DeploymentAnnotateInput types used by the HTTP write surface |
| `packages/gateway/src/engine/agent.ts:352` | I11 | Second I11 wiring site in agent.ts (the generated tools, wrapped through `buildModelGeneratedTools`) |
| `packages/gateway/src/extensions/auto-update-orchestrate.ts:42` | I16, I44 | Auto-update orchestrator calls `reverifyManifest` (the source registry's verified index, manifest hash, Vault key and the I16 signature with the index's publisher key) before it fetches the package, then checks download SHA-256, claimed hashes and tree digest before the swap; the signature is also re-verified at the next startup pass and before every spawn (I43) |
| `packages/gateway/src/extensions/auto-update-rpc.ts:24` | I2 | auto-update RPC uses extension.autoUpdate / extension.downgrade action types (HITL-gated via I2) |
| `packages/gateway/src/extensions/install-from-local/copy-and-verify.ts:44` | I16 | install-from-local: I16 fires only when manifest.publisher is present |
| `packages/gateway/src/extensions/install-from-local/copy-and-verify.ts:46` | I16 | install-from-local: requires the vault to be wired for signed extensions |
| `packages/gateway/src/extensions/install-from-local/copy-and-verify.ts:58` | I16 | install-from-local: publisher key priority chain (explicit key → file → vault cache; a local install never fetches) |
| `packages/gateway/src/extensions/install-from-local/copy-and-verify.ts:72` | I16 | install-from-local: resolved pubkey written to vault under its fingerprint (and extension.publisher_key.<id> when none) on success |
| `packages/gateway/src/extensions/verify-extensions.ts:271` | I16 | startup verification is no-op when signatureOpts is undefined (unsigned extensions skip) |
| `packages/gateway/src/extensions/verify-extensions.ts:157` | I16 | VerifyExtensionsSignatureOpts interface; signatureOpts gate description |
| `packages/gateway/src/extensions/verify-extensions.ts:244` | I16 | verifyExtensionsBestEffort docblock: hash verify + Ed25519 second pass; mesh stop on failure |
| `packages/gateway/src/extensions/verify-extensions.ts:223` | I16 | Startup verification failure records reason in SignatureDisabledRegistry and increments signatureHardDisabled |
| `packages/gateway/src/extensions/verify-signature.ts:6` | I16 | Gateway re-export shim for @nimbus-dev/sdk crypto/verify-signature.ts (MIT, license-clean) |
| `packages/gateway/src/index/tool-call-log-v29-sql.ts:3` | I11 | V29 tool_call_log is write-only from I11 wiring sites; read-only from audit.toolCalls |
| `packages/gateway/src/index/tool-call-log-v29-sql.ts:9` | I11 | audit.toolCalls is CLI-only (FORBIDDEN_OVER_LAN per I5, absent from Tauri allowlist per I7) |
| `packages/gateway/src/automation/workflow-runner/step-executors.ts:99` | I2 | workflow.run routes write steps through the ToolExecutor gate (`executeWriteStep`, via the executor `buildWorkflowWriteExecutor` builds) |
| `packages/gateway/src/ipc/consent.ts:145` | I2 | workflow consent prompts are asked by the ConsentCoordinator (`ConsentCoordinatorImpl`), not by the workflow RPC handler; the dry run's HITL step preview (`automation/workflow-dry-run.ts:69`) is informational only |
| `packages/gateway/src/ipc/server/inline-handlers.ts:286` | I2 | workflow.resume (there is no `workflow.rerun` method) continues a blocked run on the owner's attended write executor, so the same HITL gate applies as on the initial run |
| `packages/gateway/src/ipc/automation-rpc/watcher.ts:44` | I2 | watcher.create does not trigger HITL; watchers are read-only observers |
| `packages/gateway/src/ipc/automation-rpc/watcher.ts:73` | I2 | watcher.delete does not trigger HITL (watcher is gateway-local, not a cloud mutation) |
| `packages/gateway/src/ipc/deployment-rpc.ts:5` | I13 | deployment-rpc handler is NOT in Tauri ALLOWED_METHODS (only reachable via HTTP write surface) |
| `packages/gateway/src/ipc/http-routes.ts:2` | I13 | HTTP_ROUTES is the OpenAPI drift source of truth, explicitly NOT the full served route set |
| `packages/gateway/src/ipc/http-routes.ts:8` | I13 | Scope bound: writes go through dispatchWriteRoute under WRITE_ROUTE_ALLOWLIST and the drift gate does not see them |
| `packages/gateway/src/ipc/http-routes.ts:15` | I13 | Adding a route means v1.yaml too; a WRITING route additionally needs WRITE_ROUTE_ALLOWLIST |
| `packages/gateway/src/security-invariants/i13-http-write-routes.test.ts:41` | I13 | The count assertion (`toHaveLength`) for WRITE_ROUTE_ALLOWLIST, next to the exact-list assertion |
| `packages/gateway/src/ipc/http-server.ts:161` | I13/I14 | The writable DB handle is separate from the read-only handle (it needs the writable pragmas) |
| `packages/gateway/src/ipc/http-write-routes.test.ts:15` | I13 | Test asserts dispatchWriteRoute is the only handler for POST paths |
| `packages/gateway/src/ipc/http-write-routes/allowlist.ts:43` | I13 | Module is single source of truth for allowed POST paths; count assertion in security-invariants/i13-http-write-routes.test.ts |
| `packages/gateway/src/ipc/people-rpc.test.ts:8` | I13 | people.* methods are read-only and do not go through dispatchWriteRoute |
| `packages/gateway/src/ipc/preflight-rpc.ts:5` | I13 | deploy.preflight is read-only; does not use the HTTP write surface |
| `packages/gateway/src/ipc/security-rpc.ts` | I7 | security.scan is not in Tauri ALLOWED_METHODS and is FORBIDDEN_OVER_LAN; over the socket it serves `cli`, `ui` and `editor` only (I63) and its notifications reach the starting connection only |
| `packages/gateway/src/ipc/server/dispatchers/automation-rpcs.ts:197` | I2 | Extension dispatcher routes extension.update through HITL gate |
| `packages/gateway/src/ipc/http-server.ts:239` | I14 | First DB handle: `readonly: true` for query-only HTTP API paths |
| `packages/gateway/src/ipc/http-server.ts:248` | I14 | Second (writable) DB handle (`openI13WriteHandle`, line 166) for the HTTP write surfaces only; null only when no write surface is wired (no deployment, SCIM, Teams events, clips, brief or agent runs, item fetch, and no policy surface with both `authorPolicy` and `resolveAdminToken`) |
| `packages/gateway/src/platform/sandbox/sandbox-runner.ts:8` | I15 | SandboxSpawnOptions.env must be output of extensionProcessEnv() (couples I1 and I15) |
| `packages/gateway/src/platform/sandbox/sandbox-wrapper.ts:5` | I15 | sandbox-wrapper.ts is the single sandbox-execution boundary for all extension children |
| `packages/gateway/src/platform/sandbox/seccomp-filter.ts:2` | I15 | Seccomp BPF filter is an x86-64 allowlist, AUDIT_ARCH_X86_64-guarded (a call from another architecture is killed); not loaded on non-x86-64 Linux. Verdicts, first match wins: `SYS_ALLOW` allows, `SYS_BLOCK_EPERM` answers EPERM, `SYS_KILL_ALWAYS` kills, an unlisted call answers ENOSYS (not a kill), `clone` with a namespace flag kills and `clone3` answers ENOSYS. `uretprobe` and `uprobe` pass any seccomp filter by kernel design |
| `packages/gateway/src/search/vec-store.ts:16` | I9 | vec_items_* virtual-table identifier uses escapeIdentifier (not template literal) |
| `packages/gateway/src/util/timing-safe-compare.ts:4` | I10 | S6-F10/S7-F8 citation; sha256HexEqualConstantTime replaces direct !== on hash strings |
| `packages/gateway/src/util/timing-safe-compare.ts:7` | I10 | Returns false (not throws) on length mismatch, non-64-char inputs, or malformed hex |
| `packages/gateway/src/util/timing-safe-compare.ts:11` | I10 | Constant-time guarantee only covers valid-input fast path; invalid hex rejected before timingSafeEqual |
| `packages/gateway/src/util/timing-safe-compare.ts:17` | I10 | constantTimeStringEqual: canonical helper for pairing codes, bearer tokens, opaque strings |
| `packages/gateway/src/util/timing-safe-compare.ts:21` | I10 | Length-mismatch burn cycle: runs timingSafeEqual(aBuf, aBuf) to prevent length-difference timing leak |
| `packages/gateway/test/e2e/scenarios/dependency-lifecycle.e2e.test.ts:43` | I16 | E2E test exercises I16 through full install → startup → verify lifecycle |
| `packages/gateway/test/integration/db/disk-full-propagation.test.ts:296` | I14 | Integration test covers SQLITE_FULL → DiskFullError propagation through dbRun |
| `packages/gateway/test/integration/deployment/i11-envelope.test.ts:2` | I11 | Integration test verifies envelope applied on LLM path without double-wrapping on planner path |
| `packages/gateway/test/integration/deployment/i11-envelope.test.ts:6` | I11 | Integration test structure for I11 coverage |
| `packages/gateway/test/unit/connectors/lazy-mesh/connector-spawns.test.ts:37` | I1/I15 | A spawned connector runs through the sandbox wrapper, with a policy and a scoped environment |
| `packages/gateway/test/unit/connectors/lazy-mesh/connector-spawns.test.ts:153` | I1/I15 | The same for both servers of the GitHub spawn |
| `packages/gateway/test/unit/connectors/lazy-mesh/connector-spawns.workplace.test.ts:60` | I15 | The hosts and ports of the manifest are in the policy the child gets |
| `packages/gateway/src/connectors/lazy-mesh/wrap-server-spec.test.ts:143` | I15 | The working folder of a sandboxed child is its own one under the sandbox root |
| `packages/github-actions/annotate-action/src/main.ts:173` | I13 | GitHub Action reads bearer token via `getInput("token")` (wired to `secrets.NIMBUS_GATEWAY_TOKEN` in workflow YAML, never `env`) |
| `@nimbus-dev/sdk/crypto/canonical-json.ts:4` (external repo) | I16 | Canonical JSON strips signature field before serialization for Ed25519 signing |
| `@nimbus-dev/sdk/crypto/canonical-json.ts:56` (external repo) | I16 | Field order is deterministic (sorted by key); encoding is UTF-8 without BOM |
| `@nimbus-dev/sdk/crypto/verify-signature.ts:4` (external repo) | I16 | SDK primitive for verifyManifestSignature; MIT-licensed for connector author use |
| `scripts/structure-audit/check-nimbus-invariants.ts:166` | I1/I14/I15 | Static audit entry point (the rules live in `scripts/structure-audit/invariants/`): D1 (I1 spawn rule), D10 (I15 wrapServerSpec rule), D12 (I14 dbRun rule) |
| `scripts/structure-audit/invariants/spawn-vault-db-identity.ts:231` | I14 | D12 rule: direct db.run/db.exec outside DB_RUN_EXEC_ALLOW_LIST causes exit 1 |
| `scripts/structure-audit/invariants/spawn-vault-db-identity.ts:68` | I1 | D1 rule: spawn under connectors/ without extensionProcessEnv causes exit 1 |
| `scripts/structure-audit/invariants/spawn-vault-db-identity.ts:153` | I15 | D10 rule: ServerSpec under connectors/lazy-mesh/ without wrapServerSpec causes exit 1 |
| `scripts/structure-audit/invariants/policy-chatops-writes.ts:16` | I22 | D16 rule: `parsePolicyToml` imported outside `packages/gateway/src/policy/` causes exit 1 (enforcement must read EnforcedPolicy via policy-gate.ts) |
| `packages/gateway/src/agents/impact.test.ts:71` | I10 | impact.test.ts verifies no timing-sensitive comparison uses === |
| `packages/gateway/src/automation/graph-predicate.ts:140` | I2 | countItemsMatchingGraphPredicate does not leak item content or secrets; returns count only |
| `packages/gateway/src/extensions/auto-update-apply.ts:4` | I10 | Explicit carve-out: hexEqualIgnoreCase uses === because hashes are public bytes (not secret) |
| `packages/gateway/src/extensions/spawn-env.ts:3` | I1 | extensionProcessEnv is the module that owns the env allowlist; not individual spawn sites |
| `packages/gateway/src/extensions/verify-extensions.ts:271` | I16 | signatureOpts gate: verification is no-op when undefined (unsigned extensions skip) |
| `packages/gateway/src/ipc/http-auth.ts:8` | I10/I13 | http_api.deployment_token is system-level vault key; constantTimeStringEqual used for bearer token |
| `packages/gateway/src/ipc/lan-rpc.ts:17` | I5 | FORBIDDEN_OVER_LAN inline documentation: security/data/connector.addMcp/extension.*/index.reembed |
| `packages/gateway/src/ipc/lan-server.ts:160` | I5 | checkLanMethodAllowed called before onMessage; bypass by upstream wiring is impossible |
| `packages/gateway/src/perf/surfaces/bench-sqlite-contention.ts:43` | I14 | Perf bench uses dbRun even for measurements to preserve SQLITE_FULL detection |
| `packages/gateway/src/platform/assemble.ts:463` | I10 | Gateway assemble uses sha256HexEqualConstantTime for startup integrity checks |
| `packages/gateway/src/updater/updater.ts:172` | I10 | Updater state machine uses sha256HexEqualConstantTime for Ed25519-verified binary hash |
| `packages/gateway/test/integration/connectors/pipedrive-sync-fake-server.test.ts:305` | I10 | Integration test verifies Pipedrive sync does not log or compare token values directly |
