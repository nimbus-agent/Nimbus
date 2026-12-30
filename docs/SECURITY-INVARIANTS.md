# Nimbus Security Invariants

**Current ceiling:** invariants I1–I75 (I57, the incident engine, has three sub-clauses, (a) since Phase 10 IC3, (b) since IC5a and (c) since IC6; static rules D10–D61; I31, I32, I34, I36, I41, I42, I44, I45, I46, I50, I51, I52, I64 and I67 have no static rule of their own — see their own pages for why). Some static rules run the other way and belong to no invariant, so they have no invariant section: **D34** (the connector migration, Readwise unbundling spec § 7.2, whose ONE `extension.migrate` approval installs signed code, grants it a run and points it at the owner's existing Vault credential: (a) the `connector_migration` table identifier may appear only in `extensions/migration/migration-store.ts` and its DDL file `index/connector-migration-v73-sql.ts`, because an `awaiting_approval` row is the precondition `approveMigratedExtensionRun` checks before writing a grant with no prompt of its own; (b) `approveMigratedExtensionRun` may be named only by `extensions/approve-run.ts`, which defines it, and `extensions/migration/migration-engine.ts`, which calls it only after the owner's answer; (c) the `extension.migrate` consent is raised only by the engine and the RPC path — `migrationConsentViaGate` and `EXTENSION_MIGRATE_ACTION_TYPE` only in the engine and `ipc/migration-rpc.ts`, the `"extension.migrate"` literal only in the engine, `engine/executor/hitl-required.ts` (the I2 frozen set, which is what gates it) and `engine/executor/consent-display.ts` (the prompt's display copy of its payload), `createMigrationEngine` only in the engine and `platform/migration-boot.ts`, the one production constructor, and the `migrationEngine` option that carries the built instance only in `platform/assemble/extension-boot.ts` (sets it), `ipc/server/options.ts` (types it) and `ipc/server/dispatchers/migration-rpcs.ts` (hands it to `ipc/migration-rpc.ts`); identifiers matched as words after comments and string literals are stripped, so an aliased import is caught, the literal on comment-stripped source; test files are not scanned; STATED BOUND, as D33(c): a dynamically composed name evades a text scan, and a second use inside an allow-listed file is exempt whole-file. That exemption is real for `dispatchers/migration-rpcs.ts`: every dispatcher there receives the `ServerCtx` that carries the engine, and a holder could call `accept` with a consent callback of its own (`async () => true`), installing and granting with no prompt. The text rule cannot tell which function in that file reads the option, so a `security-invariants/i43-extension-spawn.test.ts` test pins that exactly one place in `dispatchers/migration-rpcs.ts` names `migrationEngine` — inside `tryDispatchMigrationRpc` — and that `ipc/migration-rpc.ts` is the only non-test file that calls the engine's `accept`; an I44 source pin separately fixes the engine's accept order — re-digest the stage, install with the built-in registry row, check the installed digest), **D33(b)** (the `extension_run_grant` table identifier — bare, quoted or schema-qualified — may appear only in `extensions/run-grant-store.ts` and its DDL file `index/extension-run-grant-v70-sql.ts`, because a run grant is the record of an owner's `extension.run` approval and nothing else may write one or read around it; STATED BOUND, the same as D32(a): a dynamically composed identifier evades a text scan, so capability confinement — only the store holds queries against the table — is the real defense; D33(a), the self-role sentinel, belongs to I43 and is described there), **D33(c)** (D33(b) confines the TABLE; D33(c) confines who may CREATE or DELETE a grant through the store: the identifier `upsertRunGrant` may appear only in `extensions/run-grant-store.ts` and `extensions/approve-run.ts` — the one caller, after the owner's `extension.run` approval — and `deleteRunGrant` only in those two and `automation/extension-store.ts`, whose uninstall drops the grant with the row and whose `setExtensionKind` drops it when an update turns the row into a starter pack; matched as a word after comments and string literals are stripped, so an aliased import `import { upsertRunGrant as x }` is caught; test files are not scanned; STATED BOUND: a dynamically composed call — a computed key on a namespace import — evades a text scan, and a second call inside an allow-listed file is exempt whole-file, so capability confinement is the real defense, as with D32(d)), **D24** (the SyncContext capability boundary, extended by `work-snapshot-confined`: `work_snapshot` is written only by its store), **D30** (every non-test file that value-imports the `bun:sqlite` `Database` constructor must name `ensureFullSqlite`, so the macOS full-SQLite install cannot be missed by a new process or Worker entry point — a platform-equality correctness rule, not a defense against an adversary; see `platform/sqlite-runtime.ts`), **D31** (every non-test gateway file that opens a listening socket via `Bun.serve`/`Bun.listen`/`net.createServer` must name a `registerListener(` CALL, anchored so `unregisterListener` — which contains that identifier as a substring — cannot satisfy it, so a new listen site among those three shapes cannot silently miss `nimbus wow`'s locality panel; STATED BOUND, two shapes this rule cannot see: a socket a LIBRARY opens internally, such as `bonjour-service`'s UDP 5353 multicast bind in `federation/mdns-discovery-provider.ts`, is invisible to this text scan and registers by hand instead, proven only by its own test; and a socket opened by a gateway-SPAWNED CHILD PROCESS, such as the CDP debugging port Chromium binds during a live `nimbus computer` browser session (`computer-use/cu-lanes/browser-launch.ts`'s `--remote-debugging-port=0`), which is why the `nimbus wow` locality panel's own heading reads "Listeners the gateway has open right now:" rather than an unqualified claim; see `locality/listener-registry.ts`), **D45** (the morning briefing delivers locally only: see its page in the list below), and **D35** (the layered config reader: a non-test gateway file may not build a `nimbus.toml` path (allowed only in `config/layered-config.ts`, `config/active-profile.ts` and `demo/seed.ts`, which writes the demo root's file), name `resolveNimbusTomlForProfile`, or call a `load*FromPath` loader outside `config/`, so every setting follows the active profile; stated bound: a dynamically composed path or file name evades the text scan, as does a nested call such as `join(getDir(), "nimbus.toml")`, which the `[^()]*` argument match cannot cross).

Canonical list of structural defenses Nimbus relies on. Each invariant names the defense, points to the production wiring that makes it active (not just defined), and lists the anti-pattern that would regress it. The B1 internal audit (Phase 4, 2026-04-25) found that several of these defenses *existed* in the codebase but had **zero production callers** — the most common root cause of High-severity findings. This document exists so that gap is impossible to re-introduce silently.

**The rule:** every invariant has a page of its own in `docs/security-invariants/`, named like its test, and at least one enforcement test in the [`packages/gateway/src/security-invariants/`](../packages/gateway/src/security-invariants/) folder, one `iNN-<slug>.test.ts` file per invariant (a long one is split by topic into `iNN-<slug>.<topic>.test.ts` beside it). A test cited on any of these pages as `<name>.test.ts` can have such `<name>.<topic>.test.ts` parts too. If you change the wiring, the test must be updated in the same commit; if you remove the defense, the test must fail.

Companion files:

- [`SECURITY.md`](./SECURITY.md) — public-facing security model and reporting policy
- [`architecture.md`](./architecture.md) §Security Model — threat-to-mitigation table
- [`CLAUDE.md`](../CLAUDE.md) / [`GEMINI.md`](../GEMINI.md) — compact summary table for AI assistants

## The invariants

| | |
| --- | --- |
| I1 | [Child-process environment scoping](./security-invariants/i01-child-env-scoping.md) |
| I2 | [HITL frozen-set membership](./security-invariants/i02-hitl-frozen-set.md) |
| I3 | [HITL gate consults `action.type`, not `payload.mcpToolId`](./security-invariants/i03-gate-action-type.md) |
| I4 | [`hitlStatus` is consent-output-only](./security-invariants/i04-hitl-status.md) |
| I5 | [LAN method allowlist is intrinsic to the LAN server](./security-invariants/i05-lan-method-allowlist.md) |
| I6 | [LAN bind defaults to loopback](./security-invariants/i06-lan-bind-loopback.md) |
| I7 | [Tauri allowlist sync](./security-invariants/i07-tauri-allowlist.md) |
| I8 | [Tauri renderer Content Security Policy is restrictive](./security-invariants/i08-renderer-csp.md) |
| I9 | [SQL parameter binding only](./security-invariants/i09-sql-binding.md) |
| I10 | [Constant-time comparison for security-sensitive byte strings](./security-invariants/i10-constant-time-compare.md) |
| I11 | [Tool-result envelope on the LLM-facing path](./security-invariants/i11-tool-output-envelope.md) |
| I12 | [DPAPI optional entropy on Windows vault entries](./security-invariants/i12-dpapi-entropy.md) |
| I13 | [HTTP write routes go through `WRITE_ROUTE_ALLOWLIST` + bearer auth](./security-invariants/i13-http-write-routes.md) |
| I14 | [All SQLite write paths route through `dbRun` / `dbExec` / `dbStmtRun`](./security-invariants/i14-sqlite-write-paths.md) |
| I15 | [Sandbox runner intrinsic to every extension spawn](./security-invariants/i15-sandbox-runner.md) |
| I16 | [Verified-publisher signature](./security-invariants/i16-verified-publisher.md) |
| I17 | [Federated answering is intrinsic to the query gate](./security-invariants/i17-federated-query-gate.md) |
| I18 | [IdP ID-token validation is intrinsic to the identity verifier; raw tokens are Vault-only](./security-invariants/i18-idp-token-validation.md) |
| I19 | [team-vault secret injection is intrinsic to the invoke gate; leak-proof and fail-closed](./security-invariants/i19-team-vault-invoke.md) |
| I20 | [a delegated HITL approval is honored only from a live, in-scope, identity-valid delegate](./security-invariants/i20-delegated-approval.md) |
| I21 | [quorum counts only DISTINCT authenticated peers; a denial fails closed](./security-invariants/i21-quorum.md) |
| I22 | [org policy applied only from a signature-verified bundle, resolved monotonic-stricter](./security-invariants/i22-org-policy.md) |
| I23 | [ChatOps operational posts are bounded to server-derived destinations](./security-invariants/i23-chatops-posts.md) |
| I24 | [a federated preflight executes only behind the LOCAL owner's HITL gate](./security-invariants/i24-federated-preflight.md) |
| I25 | [a tribal-knowledge KB capture writes only the config destination, behind the owner's HITL gate](./security-invariants/i25-tribal-kb-write.md) |
| I26 | [every connector write executes only behind the local HITL gate; the federated invoke gate rejects them, and every connector tool that runs caller-directed code](./security-invariants/i26-connector-write-confinement.md) |
| I27 | [an outbound share leaves the machine only through the share-gate, behind the owner's HITL approval of the exact redacted bytes](./security-invariants/i27-share-gate.md) |
| I28 | [MCP content enters only through the capture gate](./security-invariants/i28-mcp-capture-gate.md) |
| I29 | [egress-ledger completeness over the executor chokepoint](./security-invariants/i29-egress-ledger.md) |
| I30 | [web-clipper token minting is fail-closed behind an owner-opened pairing window](./security-invariants/i30-clip-pairing.md) |
| I31 | [Disclosure integrity: a synthesized brief never says less than the deterministic one](./security-invariants/i31-disclosure-integrity.md) |
| I32 | [clip source metadata is whitelist-constructed, so a page cannot deny ingestion of its own clip](./security-invariants/i32-clip-source-metadata.md) |
| I33 | [user-supplied code executes only through the exec gate, behind the owner's HITL approval of the exact bytes](./security-invariants/i33-exec-gate.md) |
| I34 | [locality is declared once per adapter, and a cloud adapter can never claim to be local](./security-invariants/i34-locality.md) |
| I35 | [a computer-use actuation reaches the host only inside an owner-approved envelope](./security-invariants/i35-computer-use-envelope.md) |
| I36 | [a browser-reachable file question never reaches the federation](./security-invariants/i36-browser-file-question.md) |
| I37 | [a media body reaches a non-local model only under a grant](./security-invariants/i37-media-grant.md) |
| I38 | [an unattended fleet run reaches a non-local model only under grant + budget](./security-invariants/i38-fleet-remote-budget.md) |
| I39 | [generated tools reach the network only through the broker](./security-invariants/i39-toolgen-broker.md) |
| I40 | [a saved generated tool is durable only under a live signature, never a cached hash](./security-invariants/i40-saved-tool-signature.md) |
| I41 | [a demo-rooted process never reaches the real install](./security-invariants/i41-demo-root.md) |
| I42 | [every owner-approved code server tool call needs the local owner's approval](./security-invariants/i42-user-mcp-approval.md) |
| I43 | [an installed extension's code runs only through the verified spawn path](./security-invariants/i43-extension-spawn.md) |
| I44 | [registry-sourced extension code arrives only through the verified chain, from its source registry](./security-invariants/i44-registry-verified-chain.md) |
| I45 | [a loopback HTTP listener answers only a Host header that names loopback](./security-invariants/i45-loopback-host.md) |
| I46 | [a renderer can create an extension run grant only through `migration.accept`, by id, under the baked whitelist](./security-invariants/i46-migration-accept.md) |
| I47 | [a role-pack layer is written only after the owner approved `pack.install` over its exact text](./security-invariants/i47-role-pack-layer.md) |
| I48 | [revoked or taken-down extension code is never installed, updated or spawned without an acknowledging approval](./security-invariants/i48-revoked-extension.md) |
| I49 | [extension code runs for evaluation only offline, without credentials](./security-invariants/i49-extension-eval.md) |
| I50 | [on Linux a sandboxed child's only network path is the forwarder, and the wrapper checks every connection](./security-invariants/i50-linux-net-forwarder.md) |
| I51 | [a registry's liveness and baseline evidence is shown, never acted on](./security-invariants/i51-liveness-evidence.md) |
| I52 | [audit evidence only narrows, and a stored run grant is never wider than its manifest](./security-invariants/i52-run-grant-narrowing.md) |
| I53 | [a first-party connector write reaches the model only through the owner-turn door](./security-invariants/i53-model-write-door.md) |
| I54 | [a bound connector write is dispatched only with the values its own gate-run prepare step produced](./security-invariants/i54-bound-write.md) |
| I55 | [a standing rule approves a write only inside `approvalPhase`, for an exactly matching owner-workflow action](./security-invariants/i55-standing-rule.md) |
| I56 | [a LAN session's records are encrypted only under keys from an ephemeral-DH Noise exchange, a new peer is made only by a code-keyed Noise pairing, and no v1 box path exists](./security-invariants/i56-lan-noise-session.md) |
| I57 | [the incident engine: assembling a record is inert (sub-clause (a), Phase 10 IC3), an engine-proposed action is only ever the local owner's own (sub-clause (b), Phase 10 IC5a), and a runbook parameter interpolates only typed record fields (sub-clause (c), Phase 10 IC6)](./security-invariants/i57-incident-engine.md) |
| I58 | [an outside agent proposes only what the owner approved for agents by name, and every proposal is re-derived at submit and at approval, with the approval and the definition checked once more after the owner's answer](./security-invariants/i58-agent-door.md) |
| I59 | [a workflow definition from outside this install enters the saved-workflow store only through `importWorkflowBundle()`, over the local owner's human approval of the verbatim steps](./security-invariants/i59-workflow-import.md) |
| I60 | [a saved generated tool reaches the model only on the local owner's turn, and each call runs only after a person approved its input](./security-invariants/i60-saved-tool-owner-turn.md) |
| I61 | [long-term episodic memory is opt-in, summarised by a local model from the owner's own words alone, embedded locally, and recalled only as untrusted data](./security-invariants/i61-episodic-memory.md) |
| I62 | [a secret-carrying IPC method runs only on a local connection that completed the key-file proof](./security-invariants/i62-proven-channel.md) |
| I63 | [a declared editor connection is served owner reads and refused every owner-only write and approval](./security-invariants/i63-editor-kind.md) |
| I64 | [a Vault item is deleted only after its keychain and the default keychain are checked unlocked](./security-invariants/i64-keychain-delete-unlocked.md) |
| I65 | [a web-clip PDF download is ledgered per hop, reaches non-public space only for an owner-listed start, and is extracted only in the sandboxed child](./security-invariants/i65-clip-pdf-fetch.md) |
| I66 | [the deps-update upstream read is one GitHub issue search on a re-validated upstream repository, never asked, never delegated, ledgered before dispatch](./security-invariants/i66-deps-read.md) |
| I67 | [customer identifiers leave only to the owner's connections](./security-invariants/i67-agent-masking.md) |
| I68 | [an infrastructure run gets a temporary AWS credential, never the stored one, once the owner names a source](./security-invariants/i68-iac-aws-session.md) |
| I69 | [a planted decoy never leaves through a Nimbus door, and each sighting is told](./security-invariants/i69-honeytokens.md) |
| I70 | ["signed" is a checked signature, and a package name leaves only by the owner's setting](./security-invariants/i70-supply-chain.md) |
| I71 | [the sealed vault opens only when `nimbus.toml` names it, and nothing falls back](./security-invariants/i71-sealed-vault.md) |
| I72 | [the access review changes nothing in AWS, and says "unused" only when it is known](./security-invariants/i72-access-review.md) |
| I73 | [what Okta's log says about colleagues stays in one table](./security-invariants/i73-identity-events.md) |
| I74 | [a secret GitHub found never reaches Nimbus](./security-invariants/i74-github-secret-alerts.md) |
| I75 | [the record of a security threat is the owner's alone](./security-invariants/i75-threat-records.md) |

## Static rules with a section of their own

A rule that belongs to an invariant stands at the end of that invariant's page. The other rules are described in the opening above, or by the code in `scripts/structure-audit/invariants/`.

| | |
| --- | --- |
| D24 | [a syncable reaches credentials and the index only through capabilities](./security-invariants/d24-syncable-capabilities.md) |
| D45 | [the morning briefing delivers locally only (Phase 10 MB5, OR-10-11; tied to no invariant)](./security-invariants/d45-morning-briefing-delivery.md) |
| D46 | [`item_history` (b), the incident confinement (a), the remediation confinement (c), the record tables (d) and the incident link (e) (Phase 10 IC1, IC3, IC4 and IC5a; (a) and (c) are tied to I57, (b), (d) and (e) to no invariant)](./security-invariants/i57-incident-engine.md#d46--item_history-b-the-incident-confinement-a-the-remediation-confinement-c-the-record-tables-d-and-the-incident-link-e-phase-10-ic1-ic3-ic4-and-ic5a-a-and-c-are-tied-to-i57-b-d-and-e-to-no-invariant) |
| D48 | [FinOps cost data is read and pruned by code that cannot leave the machine (Phase 10 FO2, spec § 6 and OR-10-8; tied to no invariant)](./security-invariants/d48-cost-data-readers.md) |
| D49 | [the agent door's enforcement sites (Phase 28 AD3a-1 sub-rule (b), AD3a-2a sub-rules (a), (c), (d), (e), AD5a sub-rules (g), (h); (f) retired in AD3b; tied to I58 and I42)](./security-invariants/i58-agent-door.md#d49--the-agent-doors-enforcement-sites-phase-28-ad3a-1-sub-rule-b-ad3a-2a-sub-rules-a-c-d-e-ad5a-sub-rules-g-h-f-retired-in-ad3b-tied-to-i58-and-i42) |
| D50 | [the signed workflow import's confinement (Phase S4 workflow import; tied to I59)](./security-invariants/i59-workflow-import.md#d50--the-signed-workflow-imports-confinement-phase-s4-workflow-import-tied-to-i59) |
| D52 | [long-term episodic memory's confinement (Phase 10, owner ruling OR-S4-MEM; tied to I61)](./security-invariants/i61-episodic-memory.md#d52--long-term-episodic-memorys-confinement-phase-10-owner-ruling-or-s4-mem-tied-to-i61) |
| D53 | [the deps-update upstream read's confinement (Phase 12 slice 7; tied to I66)](./security-invariants/i66-deps-read.md#d53--the-deps-update-upstream-reads-confinement-phase-12-slice-7-tied-to-i66) |
| D54 | [the source of an infrastructure child's AWS credential (Phase 12 Wave 5; tied to I68)](./security-invariants/i68-iac-aws-session.md#d54--the-source-of-an-infrastructure-childs-aws-credential-phase-12-wave-5-tied-to-i68) |
| D55 | [the sites that look for a planted decoy (Phase 12 Wave 4; tied to I69)](./security-invariants/i69-honeytokens.md#d55--the-sites-that-look-for-a-planted-decoy-phase-12-wave-4-tied-to-i69) |
| D56 | [the doors of the supply-chain evidence (Phase 12 Wave 4; tied to I70)](./security-invariants/i70-supply-chain.md#d56--the-doors-of-the-supply-chain-evidence-phase-12-wave-4-tied-to-i70) |
| D57 | [who may open the sealed vault (tied to I71)](./security-invariants/i71-sealed-vault.md#d57--who-may-open-the-sealed-vault-tied-to-i71) |
| D58 | [the access review only reads AWS (Phase 12 Wave 4; tied to I72)](./security-invariants/i72-access-review.md#d58--the-access-review-only-reads-aws-phase-12-wave-4-tied-to-i72) |
| D59 | [Okta's events have one table and few doors (Phase 12 Wave 3; tied to I73)](./security-invariants/i73-identity-events.md#d59--oktas-events-have-one-table-and-few-doors-phase-12-wave-3-tied-to-i73) |
| D60 | [the secret GitHub found is neither asked for nor read (tied to I74)](./security-invariants/i74-github-secret-alerts.md#d60--the-secret-github-found-is-neither-asked-for-nor-read-tied-to-i74) |
| D61 | [the record of a threat is read through one file (tied to I75)](./security-invariants/i75-threat-records.md#d61--the-record-of-a-threat-is-read-through-one-file-tied-to-i75) |

## How a new invariant is added

1. The defense ships with at least one production caller — never an orphan helper function.
2. A page `docs/security-invariants/iNN-<slug>.md` is added, naming the defense, the wiring site, and the anti-pattern, with a row in the list above.
3. An assertion is added to [`security-invariants/`](../packages/gateway/src/security-invariants/) folder (a new `iNN-<slug>.test.ts` file, `NN` zero-padded) that fails if the wiring is removed (typically a grep against the production source tree).
4. The compact summary in `CLAUDE.md` and `GEMINI.md` is updated.

## Worked example

Suppose a future change introduces sub-agent tool scope enforcement: every sub-agent constructs a frozen `ReadonlySet<string>` of allowed tool ids and the dispatcher refuses any call outside that scope. Adding it correctly means landing all three artefacts in one commit.

**1. Production wiring site** — in `packages/gateway/src/engine/sub-agent.ts`, the dispatcher consults the scope:

```typescript
function dispatchToolCall(toolId: string, scope: ReadonlySet<string>) {
  if (!scope.has(toolId)) throw new Error(`tool ${toolId} not in scope`);
  return tools[toolId].invoke(...);
}
```

**2. A page** — a new `docs/security-invariants/iNN-<slug>.md` titled `# INN — Sub-agent tool scope enforcement` (`NN` is the next free invariant number), and its row in the list above, naming the defense, the wiring site (`sub-agent.ts:dispatchToolCall`), the anti-pattern (any code that bypasses `dispatchToolCall`, or any mutable scope container), and the compliance recipe (always frozen sets; never call `tools[id].invoke()` directly).

**3. Enforcement test** — in a new `packages/gateway/src/security-invariants/iNN-<slug>.test.ts` (the file for the new invariant):

```typescript
test("INN — sub-agent dispatcher checks frozen tool scope", () => {
  const source = readFileSync(
    join(REPO_ROOT, "packages/gateway/src/engine/sub-agent.ts"),
    "utf8"
  );
  expect(source).toMatch(/scope\.has\(toolId\)/);
});
```

If a future refactor renames `dispatchToolCall` or removes the scope check, this test fails — and the invariant's page must either be updated to match the new wiring site, or deleted in the same commit.

**Why all three** — production wiring without a docs entry produces silent regressions on the next refactor (no audit trail). A docs entry without an enforcement test is an orphan defense (the B1 audit's exact finding for `extensionProcessEnv`, `checkLanMethodAllowed`, and the `<tool_output>` envelope). An enforcement test without a docs entry leaves future contributors guessing at what behaviour the test guards.

## How an invariant is retired

If a future architectural change makes an invariant obsolete (e.g. moving to a different IPC framework supersedes I7), its page and its row are **deleted in the same commit** as the architectural change — never left in place as documentation drift. The audit trail is the git history.

Comments moved out of the source on 2026-05-28: [migration log](./security-invariants/migration-log-2026-05-28.md).
