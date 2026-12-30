# Testing Architecture

Part of [Nimbus Architecture](../architecture.md).

| Layer | Tool | What it covers |
|---|---|---|
| **Unit** | `bun test` | Engine logic, Vault contracts, HITL invariants (gate fires for every action type in `HITL_REQUIRED`), manifest validation, PAL path resolution |
| **Integration** | `bun test` + real SQLite + subprocess | Connector sync handlers, index queries, extension loading and isolation, cross-platform path correctness. Each test: fresh temp dir + fresh DB. |
| **E2E CLI** | `bun test` + Gateway subprocess + mock MCP servers | Full CLI command flows end-to-end. Mock MCP servers implement the wire protocol without making real cloud API calls. |
| **UI Components** | Vitest + `@testing-library/react` | React components in the Tauri WebView. Vitest integrates with Vite's transform pipeline. `bun test` does not support jsdom and is not used here. |
| **E2E Desktop** | `bun test` on a built app | Every sidecar is in the bundle and the packaged CLI and gateway run, on all three platforms; no window is driven. Runs on a push to `main` that changed `packages/ui/` and nightly; optional on PRs via the `ci:e2e-desktop` label. |

**Coverage gates:**

| Scope | Threshold |
|---|---|
| Engine | ≥85% |
| Vault | ≥90% |
| Sync scheduler | ≥80% |
| Per-provider rate limiter | ≥85% |
| People graph + cross-service linker | ≥80% |
| Embedding pipeline | ≥80% |
| Workflow runner + store | ≥80% |
| Watcher engine + store | ≥80% |
| Extension registry | ≥85% |
| DB layer (`db/`) *(Phase 3.5)* | ≥85% |
| Config + profiles *(Phase 3.5)* | ≥80% |
| Telemetry collector *(Phase 3.5)* | ≥85% |
| `nimbus doctor` *(Phase 3.5)* | ≥80% |
| TUI components *(Phase 4)* | ≥80% |
| Updater state machine *(Phase 4 WS4)* | ≥80% |
| LAN server + crypto *(Phase 4 WS4)* | ≥80% |
| Perf bench harness *(Phase 4 B2)* | ≥80% |
| UI (Vitest, separate runner) *(Phase 4 WS5-A)* | ≥80% lines / ≥75% branches |
| Built-in agents (`agents/`) *(Phase 5 T3)* | ≥80% |

PRs that drop below threshold are blocked when checks are required.

**CI breakdown:**

- **PR (parallel jobs, aggregated by `pr-quality-required`):** `pr-quality-ts` (ubuntu-24.04 — typecheck → Biome → build → unit + integration + e2e + coverage gates → Vitest UI, via reusable `_test-suite.yml`); `pr-quality-rust` (ubuntu-24.04 — Rust fmt/clippy/build for `packages/ui/src-tauri`, runs only when a file under `packages/ui/src-tauri/`, `rust-toolchain.toml`, one of the two Rust set-up actions or `ci.yml` changes); `pr-quality-cross-platform` (macos-15 + windows-2025, two shards per OS that together run the same `bun test` files as the push matrix); `pr-quality-duplication` (jscpd token scan); `pr-quality-structure` (`_structure.yml`, which a documentation-only PR runs too).
- **PR opt-in:** the E2E Desktop build check when the PR carries the `ci:e2e-desktop` label **and** a file under `packages/ui/` changed.
- **Push to `main`/`develop` (full 3-platform matrix):** `ci-ts` and `ci-rust` run the same suites on `ubuntu-24.04`, `macos-15`, `windows-2025` in parallel.
- **Push to `main` changing `packages/ui/`, and nightly:** the E2E Desktop build check on the full 3-platform matrix, after `ci-rust` succeeds.
- **A red `main` opens an issue:** after a push, `ci-health-main` keeps one issue open while the suite is red and closes it on the next green run; `ci-health-desktop` does the same for the desktop build, also at night (`scripts/ci/report-ci-health.ts`), and `main-health-alert` in `security.yml` for the security scans. `weekly-health` in `org-drift-sweep.yml` does it for the weekly check of the organization's repositories. A run that somebody cancelled reports nothing.
- **Reusable workflows under `.github/workflows/`:** `_test-suite.yml` (unit + coverage + integration + e2e + UI, parameterized by runner), `_perf.yml` / `_perf-reference.yml` (B2 perf benches; `_perf.yml` benches Ubuntu only on a push to `main`, Ubuntu and Windows on a `perf`-labelled PR, and all three OSes nightly, so the macOS and Windows baselines come from the nightly runs; `scripts/perf/nightly-gate.ts` applies the PR rule to the nightly macOS run and opens an issue), `_release-only.yml` (lets the desktop upgrade smokes skip a release PR that only bumps versions), `_structure.yml` (boundaries + any-count + Nimbus invariants + every check that reads documents — wired into `ci.yml` as `pr-quality-structure` on PRs and `ci-structure` on pushes).

**Security scans:** `bun audit` + `trivy` on every PR and nightly; `CodeQL` static analysis; Dependabot alerts (no update PRs: dependencies move in periodic manual bulk updates, see [`CONTRIBUTING.md` § Updating Dependencies](../CONTRIBUTING.md#updating-dependencies)). HIGH/CRITICAL findings block merges, except an npm advisory with no fix that holds an open, dated acceptance in `scripts/structure-audit/accepted-advisories.ts` (see [`security-hardening.md`](../security-hardening.md#accepting-an-advisory-that-has-no-fix)).

**Merging:** no merge queue, and branches need not be up to date. A PR can merge once the General ruleset's required checks are green and every review thread is resolved. The ruleset also carries a `code_quality` rule at severity `all`; no GitHub Code Quality run has appeared on a recent PR, so what that rule gates in practice is unverified. The required checks, and which of them aggregate others, are listed in [`CLAUDE.md` § CI gating](../../CLAUDE.md#ci-gating).
