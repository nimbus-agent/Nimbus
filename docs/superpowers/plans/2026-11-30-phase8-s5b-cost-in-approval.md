# Phase 8 S5b — Cost Context in the Terraform Approval: Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** The Terraform apply/destroy approval shows one `Cost context` field: the cloud services the plan creates, replaces or destroys resources in, each beside the owner's average daily spend on that service over the last 30 days from their own cost lines — never a dollar delta (owner ruling P8-4, revised after builder-check Q8).

**Architecture:** `renderPlanPreview` additionally returns the plan's non-no-op resource `(type, action)` pairs (derived from the same parsed plan; the rendered, hashed text is unchanged, so I54 holds). A new pure module maps Terraform resource types to cloud-service names; a new `finops/iac-cost-context.ts` reads `cost_line` and renders the field value. The IaC host gains an optional `costContext` reader, injected into the mesh from the index DB; `buildBoundWriteCapabilities` appends the field to the settled `fields` (the `Prepared:` block) and strips the resource list before the plan leaves the gateway. Infracost (the opt-in) is a separate later slice.

**Tech Stack:** Bun, TypeScript strict, `bun:sqlite`, `bun test`.

**Spec:** `docs/superpowers/specs/2026-11-30-phase8-engineering-excellence-design.md` § 5 S5 ("Cost in the approval", default = context not delta).

## Global Constraints

- Branch `dev/asaf/phase8-s5b` off `origin/main`; worktree `.claude/worktrees/phase8-s5b`; `bun install`.
- **I54:** `PlanPreview.text`, `.lines`, `.bytes`, `.sha256` and every count stay byte-identical for every plan (the audit `diffSha256` is that text's hash). The cost field is informational, never part of what is hashed, and never changes what is approved or dispatched.
- **Never a dollar delta.** The field shows existing average daily spend per service, labelled as history; a mapped service with no cost lines prints `no history`; resource types with no mapping are listed under `unmapped` with `no history`.
- The cost read is read-only (`readCostLines` or a new read in `finops/`); `cost_line` stays written only by its store (D24). `finops/` stays network-free (D48).
- `platform/assemble/scheduler-mesh.ts` is at 498 lines (limit 499): to add the mesh option, first move a self-contained block out of it (e.g. the ownership refresher construction into `platform/assemble/ownership-boot.ts`) in the same commit; `bun run audit:file-size` must pass. `engine/executor.ts`, `engine/prepare-step.ts` and `engine/iac-settle.ts` (499) are not modified.
- New files < 500 lines; no `any`; `path.join` only where paths appear.

## Review Focus

1. **A plan whose resources map to no known service** (e.g. only `random_id`, `null_resource`) — the field says the types are unmapped and shows no number; never `$0`. (Task 2.)
2. **A mapped service with no cost lines** (cost connectors not set up) — `no history`, never `$0/day`. (Task 2.)
3. **A destroy-only plan** — the services are listed as destroyed with their history; no "savings" figure is invented. (Task 2.)
4. **The cost reader throws** (DB locked, malformed rows) — the approval still renders, without the field, and the prepare step does not fail. (Task 3.)
5. **The rendered plan text and its hash** are identical with and without the cost field. (Tasks 1, 3.)

---

### Task 1: Resource list on the plan preview

**Files:** Modify `packages/gateway/src/connectors/connector-writes/iac-plan-preview.ts` (460 lines; stays < 500); Test: a NEW file `packages/gateway/src/connectors/connector-writes/iac-plan-preview-resources.test.ts` (the existing preview test is baselined at 785 and must not grow).

**Interfaces:**
- Produces: `export type PlanResource = { readonly type: string; readonly providerName: string; readonly action: "create" | "update" | "delete" | "replace" }` and `PlanPreview.resources: readonly PlanResource[]` (non-no-op, non-read resource changes, in plan order; reads and outputs excluded).
- [ ] **Step 1: Failing tests** — a plan with `aws_instance` create, `aws_db_instance` replace, `random_id` delete and a data read → `resources` equals those three with their actions; the same plan's `text` and `sha256` equal what the current code produces (pin by rendering the plan with the resources field ignored: assert `text` is unchanged versus a golden computed before the change — copy one existing fixture whose expected text the existing test already pins); a no-op-only plan → `resources: []`.
- [ ] **Step 2–4:** RED, implement inside the existing change walk (collect `{type, providerName, action}` as each change is classified), GREEN; also run `bun test packages/gateway/src/connectors/connector-writes/iac-plan-preview` (existing goldens unchanged).
- [ ] **Step 5: Commit** — `feat(gateway): the plan preview lists its resource changes (Phase 8 S5b)`

---

### Task 2: Type → service map and the cost context text

**Files:** Create `packages/gateway/src/finops/iac-cost-services.ts` (+ test) and `packages/gateway/src/finops/iac-cost-context.ts` (+ test).

**Interfaces:**
- `export type CostServiceKey = { readonly provider: "aws" | "azure" | "gcp"; readonly label: string; readonly serviceNames: readonly string[] }` — `label` is what the owner reads (e.g. `EC2`); `serviceNames` are every spelling the cost sources use for it (Cost Explorer, CUR product code, FOCUS `ServiceName`), matched case-insensitively against `cost_line.service_name` with the same `provider`.
- `export function costServiceForType(terraformType: string): CostServiceKey | undefined` — prefix rules, longest prefix wins. Minimum table (builder may add more, each with a test): AWS `aws_instance`, `aws_ebs_`, `aws_eip`, `aws_nat_gateway`, `aws_launch_template`, `aws_autoscaling_` → EC2 (`Amazon Elastic Compute Cloud`, `Amazon Elastic Compute Cloud - Compute`, `EC2 - Other`, `AmazonEC2`); `aws_db_`, `aws_rds_` → RDS (`Amazon Relational Database Service`, `AmazonRDS`); `aws_s3_` → S3 (`Amazon Simple Storage Service`, `AmazonS3`); `aws_lambda_` → Lambda (`AWS Lambda`, `AWSLambda`); `aws_dynamodb_` → DynamoDB (`Amazon DynamoDB`, `AmazonDynamoDB`); `aws_elasticache_` → ElastiCache; `aws_eks_` → EKS (`Amazon Elastic Container Service for Kubernetes`, `Amazon Elastic Kubernetes Service`, `AmazonEKS`); `aws_lb`, `aws_alb`, `aws_elb` → ELB (`Elastic Load Balancing`, `AWSELB`); Azure `azurerm_linux_virtual_machine`, `azurerm_windows_virtual_machine`, `azurerm_virtual_machine`, `azurerm_managed_disk` → Virtual Machines / Storage as appropriate, `azurerm_storage_` → `Storage`, `azurerm_mssql_`, `azurerm_sql_` → `SQL Database`, `azurerm_kubernetes_cluster` → `Azure Kubernetes Service`; GCP `google_compute_` → `Compute Engine`, `google_storage_` → `Cloud Storage`, `google_sql_` → `Cloud SQL`, `google_cloud_run_` → `Cloud Run`, `google_container_` → `Kubernetes Engine`.
- `export function iacCostContext(db: Database, resources: readonly PlanResource[], nowMs: number): string | undefined` — `undefined` when `resources` is empty. Otherwise one line, services in order of first appearance: `<label> (<n> created, <n> updated, <n> replaced, <n> destroyed; omit zero parts): your spend averages <amount> <CUR>/day over the last 30 days` or `: no history`; joined with `; `; then, if any, `unmapped: <type, type> (no history)` (types de-duplicated, plan order); always suffixed ` — history only, not this plan's cost`. Average = sum of `effective_cost` (fall back to `billed_cost`) over the 30 whole UTC days ending yesterday, divided by 30; currency from the lines, rendered as the ISO code after the amount (`41.00 USD/day`; no symbol mapping), several currencies for one service joined by `, `; amounts to 2 decimals. Updates are counted only in the change list of a service, never priced.
- [ ] **Step 1: Failing tests** — mapping: each listed prefix, longest-prefix wins (`aws_db_instance` vs a hypothetical shorter rule), unknown type → undefined. Context (seed `cost_line` through the store's own writer `replaceCostLines` as `cost-line-store.test.ts` does): EC2 with 30 days at 41 USD → `EC2 (3 created): your spend averages 41.00 USD/day over the last 30 days — history only, not this plan's cost`; RDS with no lines → contains `RDS (1 replaced): no history`; only three `random_id` → exactly `unmapped: random_id (no history) — history only, not this plan's cost`; an in-place update → `(1 updated)`; destroy-only → `(2 destroyed)` with history, no other number; case-insensitive service-name match; lines older than 30 days ignored; empty resources → undefined.
- [ ] **Step 2–4:** RED, implement, GREEN (`bun test packages/gateway/src/finops/iac-cost-*`).
- [ ] **Step 5: Commit** — `feat(gateway): cost context for an IaC plan from the owner's cost lines (Phase 8 S5b)`

---

### Task 3: Wire it into the approval

**Files:**
- Modify `connectors/lazy-mesh/iac-runner/iac-runner-types.ts` — `IacHost.costContext?(resources: readonly PlanResource[]): string | undefined`.
- Do NOT modify `connectors/lazy-mesh/iac-runner.ts` (baselined at its ceiling, 1094). Create `connectors/lazy-mesh/iac-runner/iac-host-cost.ts` exporting `withCostContext(host: IacHost, costContext: ((r: readonly PlanResource[]) => string | undefined) | undefined): IacHost` — returns `host` itself when `costContext` is undefined, else a plain object delegating `preflight`, `recheckGit`, `terraformRunDirs` and (when present) `k8sServerFor` to `host` (bound) and adding `costContext`.
- Modify `connectors/lazy-mesh/mesh/ctor-args.ts` (`LazyConnectorMeshOptions.iacCostContext?`), `connectors/lazy-mesh/mesh.ts` — store the option, `iacHost()` returns `withCostContext(this.iacRunner, this.iacCostContext)`, and `createLazyConnectorMesh`'s inline `options` parameter type gains `iacCostContext` too (or is replaced by `LazyConnectorMeshOptions`).
- Modify `platform/assemble/scheduler-mesh.ts` — pass `iacCostContext: (r) => iacCostContext(db, r, Date.now())` (after moving a block out, see Global Constraints).
- Modify `connectors/connector-writes/preview.ts` — `PreviewPlan` gains `readonly resources?: readonly PlanResource[]` (gateway-internal; stripped before it leaves the gateway).
- Modify `connectors/registry.ts` `buildBoundWriteCapabilities` — after `settleTerraformPlan` returns `settled`: if `host.costContext` exists and `settled.plan?.resources` is non-empty, call it inside try/catch (a throw → no field, logged nowhere sensitive); append `{ label: "Cost context", value }` to `settled.fields` when a value comes back; ALWAYS return `plan` with `resources` removed so it never reaches IPC/the renderer.
- Tests: a NEW `connectors/registry-iac-cost.test.ts` (`registry.test.ts` is baselined at 1102) with a fake host, plus `connectors/lazy-mesh/iac-runner/iac-host-cost.test.ts` (delegation keeps every method; undefined reader returns the same host): field appended; reader throws → settle succeeds without the field; no reader → unchanged; `resources` absent from the returned plan; `settled.plan.text` identical in all three cases. One prompt-level test (new file beside `iac-prompt-golden.test.ts`) that the consent prompt shows `Cost context:` under `Prepared:`.
- [ ] **Step 1–4:** RED, implement, GREEN (`bun test packages/gateway/src/connectors packages/gateway/src/engine packages/gateway/src/platform/assemble`), `bun run audit:file-size`.
- [ ] **Step 5: Commit** — `feat(gateway): cost context in the Terraform approval (Phase 8 S5b)`

---

### Task 4: Docs and preflight

`docs/architecture.md` (the IaC bound-write section: the `Cost context` field, its source, "history only, never a delta", I54 untouched), `docs/roadmap.md` (Phase 8 cost row "Cost in the approval": progress note — default context shipped, Infracost opt-in open), `docs/CHANGELOG.md`, `docs/SECURITY-INVARIANTS.md` I54 entry (one sentence: the cost field is an informational Prepared field derived from local cost history; the hashed plan text is unchanged), `.claude/commands/nimbus-connector-writes.md` (the field), `.claude/commands/nimbus-file-map.md`. `bun run preflight:fast` → PASS; no `docs/superpowers/` in the diff. Commit `docs: record Phase 8 S5b (cost context in the Terraform approval)`; PR `feat(gateway): cost context in the Terraform approval (Phase 8 S5b)`, auto-merge.

## Review record

Antigravity round 1: five BINDING findings, all applied — `PreviewPlan` lives in `preview.ts`; `iac-runner.ts` is at its baseline ceiling (so the cost reader is attached by a `withCostContext` wrapper in the mesh instead); `createLazyConnectorMesh`'s inline options type; `updated` in the format; the suffix on unmapped-only text. Non-binding adopted: new registry test file, de-duplicated unmapped types, currency as ISO code and `, ` between currencies.
