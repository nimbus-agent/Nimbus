# Phase 8 S5c: Infracost opt-in for the IaC approval Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** With `[iac] cost_estimator = "infracost"`, a settled Terraform plan's approval shows Infracost's monthly cost change (`Cost (Infracost)`) beside S5b's local `Cost context`, from a sandboxed `infracost` child that sees only a copy of the exact hashed plan JSON and its own key.

**Architecture:** The settle step already verifies the plan JSON from `terraform show` against the gateway's plan hash (`engine/iac-settle.ts` `showPlan`); `connectors/registry.ts` wraps `ctx.showPlan` to keep that exact string. After `withCostField` (S5b), an async `withInfracostField` (new `connectors/iac-infracost-field.ts`) asks the IaC host's optional `infracost(planJson)` (attached like S5b's `costContext`, in `connectors/lazy-mesh/iac-host-cost.ts`), implemented in a new `connectors/lazy-mesh/iac-cost-runner.ts`: resolve `infracost`, build the per-run `iac-cost` sandbox policy, refuse when `canConfine` refuses it, append one egress row (fail-closed), write the plan copy, spawn the sandboxed one-shot child with `extensionProcessEnv({ INFRACOST_API_KEY, ... })`, bound its output and time, parse the totals, delete the copy. Every failure becomes the field's reason; the approval itself never changes.

**Tech Stack:** Bun, TypeScript strict; the gateway `SandboxRunner` (Linux bwrap + I50 forwarder, macOS SBPL, Windows AppContainer); the Infracost CLI (`infracost breakdown --path <plan.json> --format json`).

**Spec:** `docs/superpowers/specs/2026-11-30-phase8-engineering-excellence-design.md` § S5 (cost in the approval, the opt-in bullet) and owner ruling P8-4.

## Global Constraints

- No `any`; TypeScript strict. New files under 500 lines; baselined files never grow (`iac-runner.ts` 1094, `engine/prepare-step.ts`, `config/config-explain.ts`, `platform/sandbox/*`, `engine/executor.ts`, `platform/assemble.ts`, `i15-sandbox-runner.test.ts`): new code goes in new files, and a one-line registration in a baselined file is paired with a one-line saving in the same file.
- I54: the cost step runs AFTER the plan settled and was hashed, on a copy of the verified JSON; it never changes `values`, the plan text, `diffSha256` or what is approved.
- I15/D10: the child runs only through the `SandboxRunner` with a policy; the I15 write-exception list gains nothing (the profile writes nothing).
- I1: the child env is `extensionProcessEnv(...)` with only the Infracost variables added.
- I29: one egress row before the spawn; an append failure means no spawn.
- No plaintext credentials: `infracost.api_key` lives in the Vault (set with `nimbus vault set infracost.api_key`, HITL-gated); it reaches only the child's env, never a file, log, field, audit row or IPC reply.
- Default unchanged: without `[iac] cost_estimator = "infracost"` nothing new runs and no new field appears.

## Design decisions

1. **Config** `[iac]` (new `config/iac-toml.ts`, its own exact `[iac]` header match, never `[iac.drift]`): `cost_estimator = "history" | "infracost"` (default `history`). Loaded per approval through the layered reader like `[iac.drift]`; a bad value falls back to `history` with a config notice. Registered in `config-explain.ts`'s `SECTION_LOADERS` with a net-zero line edit.
2. **The exact plan JSON.** In `connectors/registry.ts`'s `settle`, `ctx.showPlan` is wrapped so the `planJson` string of the reply whose `planSha256` the settler verified is kept (the last successful reply; `settleTerraformPlan` calls `show` once per settle); no file is written by the settle step. If no string was captured, the field says so.
3. **The child** (`connectors/lazy-mesh/iac-cost-runner.ts`, one exported `runInfracost(deps, planJson, runId): Promise<InfracostResult>`):
   - Binary: `Bun.which("infracost")` then `realpathSync`, with a `resolveBinary` seam; absent → `not installed` reason, no egress, no spawn. Its install directory is the only read beside the plan copy.
   - Plan copy: a fresh `mkdtemp` directory under the gateway's temp root, `plan.json` written 0600, removed in `finally` (also on timeout).
   - Policy: id `com.nimbus.iac-cost.<runId>`; `network: ["pricing.api.infracost.io"]` (443); `filesystem.read`: the copy's directory and the binary's install directory; `filesystem.write: []`; `iacProfile` not set. Stated platform bound, the same as every iac profile today: the host allowlist is enforced on Linux (the I50 forwarder); macOS confines to port 443 (any host) and Windows to internet on/off; the filesystem and credential confinement is the same on all three.
   - `runner.canConfine(policy)` non-null → reason `the sandbox cannot confine Infracost on this machine: <reason>`, no egress row, no spawn (never an unconfined run).
   - Egress: a new appender `egress/iac-cost-egress.ts` `recordIacCostEgress(db, { runId, now })` (new source type `iac_cost` in `EGRESS_SOURCE_TYPES`, `COVERAGE_CLASSES`, `THIS_BINARY_COVERAGE`), destination `pricing.api.infracost.io`, method `infracost.breakdown`, payload summary `plan resources only` (never plan content); it throws on failure and the runner returns `egress ledger unavailable` with no spawn.
   - Spawn: `runner.spawn(binary, ["breakdown", "--path", <copy>, "--format", "json", "--no-color"], { policy, env: extensionProcessEnv({ INFRACOST_API_KEY: key, INFRACOST_SKIP_UPDATE_CHECK: "true", INFRACOST_NO_COLOR: "true", INFRACOST_ENABLE_CLOUD: "false", INFRACOST_SELF_HOSTED_TELEMETRY: "false" }), cwd: <copy dir>, windowsHide })`; stdout bounded to 1 MiB, wall clock 60 s (SIGTERM, then SIGKILL after 3 s); stderr discarded except its length (it can echo the plan).
   - Key: read from the Vault at the call (`infracost.api_key`); blank → `no Infracost API key (nimbus vault set infracost.api_key)`, no egress, no spawn.
4. **Parsing** (pure, `connectors/iac-infracost-parse.ts`): the JSON's `currency`, `pastTotalMonthlyCost`, `totalMonthlyCost`, `diffTotalMonthlyCost` (decimal strings, possibly null); a non-zero exit, bad JSON, a missing total or a non-decimal value is a reason, never a guessed number. Field text: `Cost (Infracost)`: `monthly $<past> → $<total> (<+/-$diff>/month), Infracost list prices; informational, not part of the approval`; a currency other than USD is printed by its code. Unsupported-resource counts (`summary.totalUnsupportedResources`) are named when non-zero.
5. **Attaching it.** `IacHost` gains optional `infracost?(planJson: string): Promise<InfracostResult>` in `iac-runner-types.ts`; `withCostContext` in `iac-host-cost.ts` becomes `withCostReaders(host, { costContext, infracost })` (same delegation); `withInfracostField(settled, planJson, host.infracost)` in `connectors/iac-infracost-field.ts` appends the field after S5b's `Cost context`, swallows a throw into a reason field, and is skipped entirely when the estimator is `history`. `platform/assemble/scheduler-mesh.ts` builds the reader with `db`, the vault, the sandbox runner and the config dir (it already builds `iacCostContext`).
6. **Static rules and tests:** D43(d)'s `com.nimbus.iac-` allowlist gains `iac-cost-runner.ts` (rule + `SECURITY-INVARIANTS.md` D43 text + its test, same commit); D10-spawn is satisfied (`extensionProcessEnv` beside the spawn); D25 (the spawn lives under `lazy-mesh/`); `check-windows-console-hide` (`windowsHide`); the i15 write-list allowlist is unchanged (no write); i29 coverage classes updated with `iac_cost`; `PLATFORM_VAULT_KEYS` gains `infracost.api_key`.

## Review Focus

1. The API key in any log, field, audit row, egress summary, error or IPC reply; plan content (sensitive values) in the egress summary or a reason.
2. A spawn without an egress row; an egress row without a spawn when `canConfine` refuses; an unconfined run on any OS.
3. The approved plan, `values` or `diffSha256` changing because of the cost step; the field appearing with the estimator at `history`.
4. A stuck or chatty child: the timeout, the output bound and the copy's deletion on every path.
5. A parsed number that Infracost did not report (null totals, a non-USD currency, unsupported resources).

---

### Task 1: Config and the egress class

**Files:** `config/iac-toml.ts` (+ test), `config/config-explain.ts` (net-zero), `egress/iac-cost-egress.ts` (+ test), `egress/egress-source-type.ts`, `egress/egress-coverage.ts`, `security-invariants/i29-egress-ledger.test.ts` (if its pinned list needs the class), `scripts/structure-audit/invariants/spawn-vault-db-identity.ts` (`PLATFORM_VAULT_KEYS`).

- [ ] Tests first: `[iac]` parses `history`/`infracost`, refuses others with a fallback notice, ignores `[iac.drift]`; the appender writes one row with the fixed destination, method and summary, and throws when the append fails.
- [ ] Implement; pass; commit.

### Task 2: The runner and its parser

**Files:** `connectors/lazy-mesh/iac-cost-runner.ts` (+ tests in new files), `connectors/iac-infracost-parse.ts` (+ test), the D43(d) allowlist (rule, doc, test).

- [ ] Tests first (fake `SandboxRunner`, fake vault, fake egress, injected `resolveBinary`, timers): not installed → reason, no egress, no spawn; no key → same; `canConfine` refuses → same; egress throws → no spawn; the policy (id, the one network host, the two reads, no write); the env (the key plus the four variables over `extensionProcessEnv`); the copy written 0600 and removed on success, failure and timeout; output over 1 MiB → reason; timeout → SIGTERM then SIGKILL, reason; non-zero exit → reason, stderr never in it; the parser (each field, null totals, non-USD, unsupported resources, bad JSON).
- [ ] Implement; pass; commit.

### Task 3: Into the approval

**Files:** `connectors/iac-infracost-field.ts` (+ test), `connectors/lazy-mesh/iac-host-cost.ts`, `connectors/lazy-mesh/iac-runner-types.ts`, `connectors/registry.ts` (`showPlan` capture + one call), `platform/assemble/scheduler-mesh.ts` (+ the mesh wiring test).

- [ ] Tests first: with `history` no field and no runner call; with `infracost` the field follows `Cost context`; a runner throw is a reason field; `values`, `plan` and the plan text are byte-identical with and without the field; the captured JSON is the verified reply's.
- [ ] Implement; pass; commit.

### Task 4: Docs, preflight, review, PR

`docs/cli-reference.md` (`[iac] cost_estimator`, `infracost.api_key`, the field), `docs/architecture.md`, `docs/SECURITY-INVARIANTS.md` (D43(d) list; the I15 and I29 notes for the `iac-cost` profile and the `iac_cost` class), `docs/roadmap.md` (cost in the approval: Infracost ✅), `docs/CHANGELOG.md`, `.claude/commands/nimbus-file-map.md`. `bun run preflight:fast` → PASS; `bun test packages/gateway packages/cli scripts`; final review; fix pass; PR `feat(gateway): Infracost opt-in for the IaC approval's cost block (Phase 8 S5c)`, auto-merge.

## Review record
