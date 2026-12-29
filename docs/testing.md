# Testing

Five-layer pyramid:

1. **Unit (`bun test`)** — Engine logic, Vault contracts, HITL invariants, manifest validation. Co-located with source. Runs in milliseconds.
2. **Integration (`bun test` + real SQLite)** — connector sync, index queries, extension loading and isolation. Each test gets a fresh temp dir + fresh DB.
3. **E2E CLI (`bun test` + Gateway subprocess)** — full CLI command flows against a real Gateway backed by mock MCP servers.
4. **UI Components (Vitest + Testing Library)** — React components in the Tauri WebView. Vitest is used here because `bun test` does not support jsdom.
5. **E2E Desktop (build check)** — builds the desktop app on all three platforms, then checks the build: every sidecar is in it, the channel marker is right, and the packaged CLI and gateway run (`scripts/desktop/check-desktop-bundle.ts`, called by `packages/ui/test/e2e/`). No window is opened or driven. Runs on a push to `main` that changed `packages/ui/` and nightly (a release tag does not run it), and on a PR only when it carries the `ci:e2e-desktop` label and touches `packages/ui/`. Without a build the test is skipped on a developer's machine and fails when `CI` is `true`.

Run `bun run preflight` for full CI parity before opening a PR (`bun run preflight:fast` for the cheap static gates).

**Where tests and their helpers live.** A test sits beside the code it tests as `<module>.test.ts`. A long one is split by topic into `<module>.<topic>.test.ts` files beside it (the same 500-line goal as source files, `bun run audit:file-size`). What the parts share (fixtures, fakes, a `setup<Module>Tests()` that registers the hooks and returns the state) goes into `testing/<module>.test-helpers.ts`, never into another `.test.ts` file. `bun run audit:boundaries` keeps shipped code from importing test support, and the coverage floor, Sonar and the mutation run treat it as test code.

Security scans: `bun audit`, `trivy`, CodeQL on every PR; Dependabot alerts for vulnerable dependencies (updates are manual, see [`CONTRIBUTING.md` § Updating Dependencies](./CONTRIBUTING.md#updating-dependencies)). HIGH/CRITICAL findings block merges unless [`scripts/structure-audit/accepted-advisories.ts`](../scripts/structure-audit/accepted-advisories.ts) holds an open, dated acceptance for one that has no fix, and `bun run audit:advisories` blocks any live advisory, of any severity, that has no current dated decision there — see [`security-hardening.md`](./security-hardening.md#accepting-an-advisory-that-has-no-fix). SonarCloud is a blocking quality gate. License compatibility (`bun run audit:js-licenses` + `cargo-deny`) and committed-secret detection (`gitleaks`) are also enforced on every PR — see [`license-policy.md`](./license-policy.md) and [`SECURITY.md`](./SECURITY.md).

**Structure-audit gates** (also CI-enforced) sit alongside the test pyramid:

- `bun run audit:invariants` — runtime-test complement: static rules `D10`–`D59`, covering `I1` (`spawn` under `connectors/` uses `extensionProcessEnv()`), the vault-key allow-list (`D11`), `I14` (`D12` — direct `db.run` / `db.exec` outside `db/write.ts`), `I15` (`D10` — every `ServerSpec` under `connectors/lazy-mesh/` routes through `wrapServerSpec(...)`), and a `D`-numbered rule each (several of them multi-part) for `I17`–`I19`, `I22`–`I27`, `I29`, `I33`, `I35`, `I37`, `I38`, `I39` (whose `D29(d)` also confines `I40`'s saved-tool accessor) and most later ones. Some guard no invariant, `D24`, `D25`, `D30` and `D31` among them: the SyncContext capability boundary, hidden connector spawns, full-SQLite initialisation and listener registration. The runtime tests in `security-invariants/` stay authoritative; this gate just fails first. See [`SECURITY-INVARIANTS.md`](./SECURITY-INVARIANTS.md) for the rule-to-invariant map.
- `bun run audit:openapi-drift` — fails if `packages/gateway/openapi/v1.yaml` and `HTTP_ROUTES` disagree.
- `bun run audit:coverage-floor` — per-file coverage floor (≥85% line, ≥80% branch) with a ratcheting baseline; prevents new files from landing under-tested.
- `bun run audit:boundaries`, `audit:dead-code`, `audit:duplication`, `audit:any` — package-boundary / unused-export / token-duplication / `any`-usage gates (Phase 4 B3 structure audit).

For the full per-subsystem coverage-gate table (`test:coverage:engine` / `agents` / `vault` / `sandbox` / `embedding` / `metrics` / `preflight` / `deployment` and a dozen more) and the environment-variable overrides each gate respects, see the [`nimbus-commands`](../.claude/commands/nimbus-commands.md) skill / reference file.

For deeper detail on which test layer to use for each subsystem, see [`.claude/commands/nimbus-testing.md`](../.claude/commands/nimbus-testing.md).
