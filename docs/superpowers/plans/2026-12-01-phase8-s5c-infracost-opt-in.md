# Phase 8 S5c: Infracost opt-in for the IaC approval Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** With `[iac] cost_estimator = "infracost"`, a settled Terraform plan's approval shows Infracost's monthly cost (`Cost (Infracost)`) beside S5b's local `Cost context`. The figure comes from a sandboxed `infracost` child. The child sees only its own key and a scrubbed copy of the exact hashed plan JSON, with sensitive values, variables and outputs removed.

**Architecture:** The settle step already verifies the plan JSON from `terraform show` against the gateway's plan hash (`engine/iac-settle.ts` `showPlan`); `connectors/registry.ts` wraps `ctx.showPlan` to keep that exact string. After `withCostField` (S5b), and only for an owner-facing apply plan, an async `withInfracostField` (new `connectors/iac-infracost-field.ts`) asks the IaC host's optional `infracost(planJson)`. That method is attached like S5b's `costContext`, in `connectors/lazy-mesh/iac-host-cost.ts`, and implemented in a new `connectors/lazy-mesh/iac-cost-runner.ts`. The runner does these steps in order:
1. Scrub the JSON.
2. Resolve `infracost`.
3. Build the per-run `iac-cost` sandbox policy, and refuse when `canConfine` refuses it.
4. Append one egress row (fail-closed).
5. Write the scrubbed copy.
6. Spawn the sandboxed one-shot child with `extensionProcessEnv({ INFRACOST_API_KEY, ... })` and an empty disposable home.
7. Bound the child's output and time.
8. Parse the totals.
9. Delete the run directory.

Every failure becomes the field's reason; the approval itself never changes.

**Tech Stack:** Bun, TypeScript strict; the gateway `SandboxRunner` (Linux bwrap + I50 forwarder, macOS SBPL, Windows AppContainer); the open-source Infracost CLI v0.10.x (`infracost breakdown --path <plan.json> --format json`; v0.10.51, 2026-11-25, verified from its source; see "Infracost facts" below).

**Spec:** `docs/superpowers/specs/2026-11-30-phase8-engineering-excellence-design.md` § S5 (cost in the approval, the opt-in bullet) and owner ruling P8-4.

## Global Constraints

- No `any`; TypeScript strict.
- New files are under 500 lines. Baselined files never grow: `iac-runner.ts` 1094, `engine/prepare-step.ts`, `config/config-explain.ts` 519, `platform/sandbox/*`, `engine/executor.ts`, `platform/assemble.ts`, `i15-sandbox-runner.test.ts`. New code goes in new files, and an edit to a baselined file is net-zero in that file.
- I54: the cost step runs AFTER the plan settled and was hashed, on a scrubbed copy of the verified JSON; it never changes `values`, the plan text, `diffSha256` or what is approved.
- I15/D10: the child runs only through the `SandboxRunner` with a policy (a one-shot child, like `exec/exec-run.ts`, not a lazy-mesh `ServerSpec`; documented as such); the I15 write-exception list gains nothing (`write: []`; the only writable path is the empty per-run home that every runner makes of `cwd`).
- I1: the child env is `extensionProcessEnv(...)` with only the Infracost variables and the home overrides added.
- I29: one egress row before the spawn; an append failure means no spawn.
- No plaintext credentials: `infracost.api_key` lives in the Vault (set with `nimbus vault set infracost.api_key`, HITL-gated). It reaches only the child's env, never a file, log, field, audit row or IPC reply.
- Default unchanged: without `[iac] cost_estimator = "infracost"` nothing new runs and no new field appears.

## Infracost facts (v0.10.51 source, `internal/config/config.go`, `cmd/infracost/run.go`, `internal/apiclient/pricing.go`, `internal/vcs/metadata.go`)

- **Configuration:** every setting is read through `envconfig` with the `INFRACOST_` prefix:
  - `API_KEY`, `SKIP_UPDATE_CHECK`, `NO_COLOR`;
  - `ENABLE_CLOUD`, `ENABLE_CLOUD_UPLOAD`, `ENABLE_DASHBOARD` (default false);
  - `PRICING_CACHE_DISABLED`, `USAGE_API_ENDPOINT` (default empty);
  - `INFRACOST_DISABLE_ENVFILE`.
- **Hosts:** the default pricing host is `https://pricing.api.infracost.io`, and every run also POSTs one `/event` (version, OS and CI environment) to that same host. Dashboard upload happens only when cloud upload is explicitly enabled. The usage API is called only when `USAGE_API_ENDPOINT` is set.
- **The plan file:** it is not uploaded. Per Infracost's FAQ and the run path, the CLI extracts the cost-relevant parameters and queries prices.
- **Git:** VCS metadata is read in-process with go-git (no `git` child), so the default Linux seccomp filter suffices (`iacProfile` stays unset).
- **Newer docs:** they describe a different `infracost scan` product with `INFRACOST_CLI_AUTHENTICATION_TOKEN`. That product is out of scope (stated bound). The output's `version` field must be `"0.2"` (the v0.10 JSON schema), else the reason is `unsupported Infracost output (version <v>); Nimbus supports the v0.10 CLI`.

## Design decisions

1. **Config** `[iac]` (new `config/iac-toml.ts`, its own exact `[iac]` header match, never `[iac.drift]`):
   - `cost_estimator = "history" | "infracost"` (default `history`).
   - It is loaded per approval through the layered reader, like `[iac.drift]`. A bad value falls back to `history` with a config notice.
   - It is registered in `config-explain.ts`'s `SECTION_LOADERS` with a net-zero edit: two added lines (the import and the entry) are offset by two saved lines in the same file.
2. **When it runs.**
   - `registry.ts`'s `settle` calls `withInfracostField` only when all of these hold:
     - the estimator is `infracost`;
     - `ctx.driftCheck !== true` (the unattended drift check discards fields);
     - the row is not `*_refresh_only`;
     - the settled plan has at least one resource change (the same gate as `withCostField`).
   - In every other case there is no runner call, no egress row and no field.
3. **The exact plan JSON.** In `connectors/registry.ts`'s `settle`, `ctx.showPlan` is wrapped. The wrapper keeps the `planJson` string of the reply whose `planSha256` the settler verified: the last successful reply (`settleTerraformPlan` calls `show` once per settle). The settle step writes no file. If no string was captured, the field says so.
4. **Scrubbing** (pure, new `connectors/iac-plan-scrub.ts`, `scrubPlanForPricing(planJson: string): string | null`):
   - Kept: `format_version`, `terraform_version`, `planned_values` (outputs dropped), `resource_changes`, `prior_state` (outputs dropped), and `configuration` (each module's `provider_config` and `variables` dropped, `module_calls` recursed).
   - Dropped: `variables`, `output_changes`, `checks`, and every other top-level key.
   - Every value Terraform marks sensitive becomes `null`, walking the mask beside it:
     - `resource_changes[].change.before`/`after` by `before_sensitive`/`after_sensitive`;
     - each `planned_values`/`prior_state` resource's `values` by its `sensitive_values`.
   - Mask rules: a mask of `true` nulls the whole value; an object or array mask recurses; a missing mask leaves the value.
   - Bad JSON, a non-object root or a non-object `resource_changes` entry → `null` (reason `the plan could not be prepared for Infracost`, no egress, no spawn).
   - Stated bound: non-sensitive resource attributes and topology still reach the child. On macOS (port 443 to any host) and Windows (internet on/off) the platform cannot pin the child to Infracost's host; on Linux the I50 forwarder does.
5. **The child** (`connectors/lazy-mesh/iac-cost-runner.ts`, exported `createIacCostRunner(deps)` returning `{ run(planJson): Promise<InfracostResult>; killAll(): void }`):
   - **Run id:** 16 hex characters from `randomBytes(8)`; the policy id is `com.nimbus.iac-cost.<runId>` (short enough for an AppContainer profile name).
   - **Binary:** `Bun.which("infracost")` then `realpathSync`, with a `resolveBinary` seam. Absent → `not installed` reason, no egress, no spawn.
   - **Read grants:** the install reads come from the `iac-runner.ts` facade's `installReads(binary, platform, "terraform", env)`:
     - the file only on POSIX;
     - nothing for a system-owned directory or on Windows.
     - (audit:split-privacy: import from the facade, never `iac-runner/…`.)
   - **Run directory:** `<cacheDir>/iac-cost-runs/<runId>/` with two subdirectories:
     - `plan/` holds the scrubbed `plan.json`, written 0600, and is read-only to the child;
     - `home/` is empty and is the child's `cwd`, `HOME`, `XDG_CONFIG_HOME`, `XDG_CACHE_HOME`, `USERPROFILE`, `APPDATA` and `LOCALAPPDATA`.
     - The run directory is removed in `finally` (success, failure and timeout).
     - Each run first removes sibling run directories older than 10 minutes, so crash leftovers do not linger.
   - **Policy:**
     - `network: ["pricing.api.infracost.io"]` (443);
     - `filesystem.read`: `[<run>/plan, ...installReads]`;
     - `filesystem.write: []`, written literally (i15's literal-write rule);
     - `iacProfile` not set.
     - Stated platform bound: host allowlist on Linux only (I50); macOS port 443 to any host; Windows internet on/off.
   - **Confinement check:** if `runner.canConfine(policy)` returns non-null, the reason is `the sandbox cannot confine Infracost on this machine: <reason>`. There is no egress row and no spawn (never an unconfined run).
   - **Key:** read from the Vault at the call (`infracost.api_key`). Blank → `no Infracost API key (nimbus vault set infracost.api_key)`, no egress, no spawn.
   - **Egress:** a new appender `egress/iac-cost-egress.ts` `recordIacCostEgress(db, { runId, now })`:
     - source type `iac_cost`;
     - destination `pricing.api.infracost.io`;
     - method `infracost.breakdown`;
     - payload summary `price lookups for scrubbed plan resources, one run event` (never plan content).
     - It throws on failure, and the runner returns `egress ledger unavailable` with no spawn.
   - **Spawn:** `runner.spawn(binary, ["breakdown", "--path", <run>/plan/plan.json, "--format", "json", "--no-color"], { policy, env, cwd: <run>/home, stdio: ["ignore", "pipe", "pipe"], releaseGrantsOnExit: true })`.
     - `env` is `extensionProcessEnv({...})` with:
       - `INFRACOST_API_KEY`;
       - `INFRACOST_SKIP_UPDATE_CHECK=true`, `INFRACOST_NO_COLOR=true`;
       - `INFRACOST_ENABLE_CLOUD=false`, `INFRACOST_ENABLE_CLOUD_UPLOAD=false`, `INFRACOST_ENABLE_DASHBOARD=false`;
       - `INFRACOST_PRICING_CACHE_DISABLED=true`, `INFRACOST_DISABLE_ENVFILE=true`;
       - the home variables.
     - `extensionProcessEnv(` stays within 6 lines of `runner.spawn(` (D10-spawn); `env:` starts with it (i01).
     - No `windowsHide`: `SandboxSpawnOptions` has none, and `win32.ts` hides the window.
   - **Bounds:**
     - stdout is capped at 8 MiB (plans up to 4 MiB per `iac-limits.ts`);
     - wall clock is 60 s: SIGTERM, then SIGKILL after 3 s;
     - stderr is discarded except its length (it can echo the plan);
     - exit 159 on Linux → `Infracost was stopped by the Linux sandbox (seccomp)`.
   - **Shutdown:** live children are tracked, and `killAll()` is called from `LazyConnectorMesh.disconnect()` beside `this.iacRunner.stop()` (`mesh.ts`), and `run` refuses after it (`the gateway is stopping`), so a macOS `sandbox-exec` child cannot outlive the gateway. This design branch predates S5b; every path is checked against `origin/main`.
6. **Parsing** (pure, `connectors/iac-infracost-parse.ts`):
   - It requires `version === "0.2"` and reads `currency`, `totalMonthlyCost`, `pastTotalMonthlyCost` and `diffTotalMonthlyCost` (decimal strings or null), plus `summary.totalUnsupportedResources`.
   - A non-zero exit, bad JSON, an unsupported version, a null or missing `totalMonthlyCost`, or a non-decimal value is a reason, never a guessed number.
   - Field text:
     - With past and diff present: `Cost (Infracost)`: `monthly $<past> → $<total> (<+/-$diff>/month), Infracost list prices; informational, not part of the approval`.
     - With either null (greenfield, no prior state): `monthly $<total>, …` with the same tail.
   - A currency other than USD is printed by its code. A non-zero unsupported-resource count is named.
7. **Attaching it.**
   - `IacHost` (`connectors/lazy-mesh/iac-runner/iac-runner-types.ts`) gains an optional `infracost?(planJson: string): Promise<InfracostResult>`.
   - `withCostContext` in `iac-host-cost.ts` becomes `withCostReaders(host, { costContext, infracost })` (same delegation).
   - `withInfracostField(settled, planJson, host.infracost)` in `connectors/iac-infracost-field.ts` appends the field after S5b's `Cost context` and swallows a throw into a reason field.
   - **Threading:** `iacInfracost` goes through `connectors/lazy-mesh/mesh/ctor-args.ts` and `connectors/lazy-mesh/mesh.ts` (both `LazyConnectorMesh` and `createLazyConnectorMesh`'s inline options type), as `iacCostContext` does.
   - **Sandbox runner:** `SchedulerWithMeshOpts` (`platform/assemble/scheduler-mesh-opts.ts`) takes the `sandboxRunner` in place of `userMcpCanConfine`; `scheduler-mesh.ts` derives `userMcpCanConfine` from it. `platform/assemble.ts` changes one line for one line (net-zero).
   - `scheduler-mesh.ts` builds the runner with `db`, the vault, the sandbox runner and `paths.cacheDir`. When `paths.demo === true` it builds no runner (I41).
8. **Static rules and tests:**
   - **D43(d):** the `com.nimbus.iac-` allowlist gains `iac-cost-runner.ts` (rule + `SECURITY-INVARIANTS.md` D43 text + its test, same commit).
   - **New D22 confinement row:** `recordIacCostEgress` may be named only in `egress/iac-cost-egress.ts` and `connectors/lazy-mesh/iac-cost-runner.ts`, like D22(c)/(f)/(h) (rule + doc + test).
   - **D25:** the spawn lives under `lazy-mesh/`.
   - **PLATFORM_VAULT_KEYS** gains `infracost.api_key`.
   - **`SENSITIVE_VALUE_PATTERNS`:** `audit/format-audit-payload.ts` gains the Infracost key shape `ico-[A-Za-z0-9]{20,}` (defense in depth; a test).
   - **I29 coverage:** `iac_cost` is inserted in `COVERAGE_CLASSES` in alphabetical order (between `http` and `mcp`) and in `ALL_NONE_COVERAGE`, as `"none"` in Task 1. It is raised to `"per-run"` in `THIS_BINARY_COVERAGE` only in Task 3, the commit that wires the production caller (`egress-coverage.ts`'s sequencing rule; one run may make several batched pricing requests behind one row).
     - Same commits: `egress/egress-coverage.test.ts`, `security-invariants/i29-egress-ledger.test.ts`'s pinned `claimed` array, and `packages/cli/src/commands/prove.ts` `COVERAGE_CLASS_LABELS`.
     - The boot marker changes, so a `nimbus prove` window spanning the upgrade reads `indeterminate`; this is noted in the CHANGELOG, and it is not breaking.

## Review Focus

1. The API key in any log, field, audit row, egress summary, error or IPC reply; a sensitive plan value in the copy the child reads, the egress summary or a reason.
2. A spawn without an egress row; an egress row without a spawn when scrubbing, the key, the binary or `canConfine` refuses; an unconfined run on any OS.
3. The approved plan, `values` or `diffSha256` changing because of the cost step; the runner called for a drift check, a refresh-only apply, a no-change plan, or with the estimator at `history`.
4. A stuck or chatty child: the timeout, the output bound, the run directory's deletion on every path, `killAll` on shutdown.
5. A parsed number that Infracost did not report (null totals, a non-USD currency, unsupported resources, an unknown output version).

---

### Task 1: Config, the egress class and the scrubber

**Files:**
- `config/iac-toml.ts` (+ test), `config/config-explain.ts` (net-zero);
- `egress/iac-cost-egress.ts` (+ test), `egress/egress-source-type.ts`, `egress/egress-coverage.ts` (`iac_cost: "none"`) + `egress-coverage.test.ts`, `cli/src/commands/prove.ts` label;
- `connectors/iac-plan-scrub.ts` (+ test);
- the D22 confinement row (rule + doc + test);
- `scripts/structure-audit/invariants/spawn-vault-db-identity.ts` (`PLATFORM_VAULT_KEYS`), `audit/format-audit-payload.ts` (+ test).

- [ ] Tests first:
  - `[iac]` parses `history`/`infracost`, refuses others with a fallback notice, and ignores `[iac.drift]`.
  - The appender writes one row with the fixed destination, method and summary, and throws when the append fails.
  - The scrubber:
    - a `sensitive = true` attribute in `after`, `before`, `planned_values` and `prior_state` becomes null;
    - a nested mask recurses;
    - `variables`, `output_changes` and outputs are gone;
    - `provider_config` is gone;
    - a non-sensitive attribute survives byte-equal;
    - bad JSON → null.
  - The `ico-` pattern is redacted.
- [ ] Implement; pass; commit.

### Task 2: The runner and its parser

**Files:** `connectors/lazy-mesh/iac-cost-runner.ts` (+ tests in new files), `connectors/iac-infracost-parse.ts` (+ test), the D43(d) allowlist (rule, doc, test).

- [ ] Tests first. Fakes: `SandboxRunner`, vault and egress, plus an injected `resolveBinary`, timers and platform.
  - **Refusals, each with no egress and no spawn:**
    - not installed → reason;
    - no key;
    - `canConfine` refuses;
    - the scrubber refuses.
  - **Egress throws** → no spawn.
  - **The policy:**
    - id `com.nimbus.iac-cost.<16 hex>`;
    - the one network host;
    - reads `[<run>/plan, binary file]` on linux/darwin, `[<run>/plan]` on win32 and for a `/usr/bin` binary;
    - `write: []`.
  - **The spawn options:**
    - `cwd` is the home directory, not the plan directory;
    - `releaseGrantsOnExit: true`;
    - `stdio` is piped.
  - **The env:** the key, the eight `INFRACOST_*` variables and the home variables over `extensionProcessEnv`.
  - **The copy:**
    - it holds the scrubbed JSON, written 0600;
    - the run directory is removed on success, failure and timeout;
    - a stale sibling older than 10 minutes is swept.
  - **Child limits:**
    - output over 8 MiB → reason;
    - timeout → SIGTERM then SIGKILL, reason;
    - non-zero exit → reason, with stderr never in it;
    - exit 159 → the seccomp reason;
    - `killAll` kills a live child.
  - **The parser:**
    - each field;
    - null past/diff → total only;
    - null total → reason;
    - non-USD;
    - unsupported resources;
    - version other than `0.2` → reason;
    - bad JSON.
- [ ] Implement; pass; commit.

### Task 3: Into the approval

**Files:**
- `connectors/iac-infracost-field.ts` (+ test);
- `connectors/lazy-mesh/iac-host-cost.ts`, `connectors/lazy-mesh/iac-runner/iac-runner-types.ts`;
- `connectors/registry.ts` (`showPlan` capture + the gated call);
- `connectors/lazy-mesh/mesh/ctor-args.ts`, `connectors/lazy-mesh/mesh.ts`;
- `platform/assemble/scheduler-mesh-opts.ts`, `platform/assemble/scheduler-mesh.ts`, `platform/assemble.ts` (net-zero) (+ the mesh wiring test);
- `egress-coverage.ts` raise to `per-run` + `egress-coverage.test.ts` + `i29-egress-ledger.test.ts`.

- [ ] Tests first:
  - With `history`: no field and no runner call. Likewise for `driftCheck`, a refresh-only row and a no-change plan.
  - With `infracost`: the field follows `Cost context`.
  - A runner throw is a reason field.
  - `values`, `plan` and the plan text are byte-identical with and without the field.
  - The captured JSON is the verified reply's.
  - A demo-rooted mesh builds no runner.
  - `userMcpCanConfine` still reaches the user-MCP path.
- [ ] Implement; pass; commit.

### Task 4: Docs, preflight, review, PR

- **Docs:**
  - `docs/cli-reference.md`: `[iac] cost_estimator`, `infracost.api_key`, the field, the v0.10 CLI requirement and the platform bound.
  - `docs/architecture.md`.
  - `docs/SECURITY-INVARIANTS.md`: the D43(d) list; the new D22 row; the I15 note for the one-shot `iac-cost` child; the I29 note for the `iac_cost` class; the scrubbing and its bound.
  - `docs/roadmap.md`: cost in the approval, Infracost ✅.
  - `docs/CHANGELOG.md`: including the `prove` boot-marker note.
  - `.claude/commands/nimbus-file-map.md`.
- **Checks:** `bun run preflight:fast` → PASS; `bun test packages/gateway packages/cli scripts`.
- **Review:** final review; fix pass.
- **PR:** `feat(gateway): Infracost opt-in for the IaC approval's cost block (Phase 8 S5c)`, with auto-merge.

## Review record

- Round 1 (Antigravity, CHANGES REQUIRED). All seven binding findings were applied:
  1. A scrubbed copy, not the raw plan.
  2. Sandbox spawn fixes: no `windowsHide`, `releaseGrantsOnExit`, and the file-only install read through `installReads`.
  3. The CLI's real behaviour: the v0.10 facts verified from source, the null past/diff handling, an empty home as `cwd` with a read-only plan dir, and the cloud, upload and dashboard flags off.
  4. Drift checks, refresh-only rows and no-change plans are skipped.
  5. Corrected paths, the sandbox-runner wiring through `scheduler-mesh-opts`, the mesh ctor threading, and the demo guard.
  6. The coverage class `none` in Task 1 and `per-run` in Task 3, alphabetical, with the pinned tests and the `prove` labels.
  7. The default seccomp filter, justified by go-git running in-process; exit 159 maps to a reason.
- Non-binding suggestions taken: the one-shot I15 note, the run directories under `cacheDir` with a sweep, the 8 MiB cap, the static-rule traps written into the steps, the D22 row, `killAll` on shutdown, the `ico-` pattern, the hex run id, and the two-line config-explain offset.
