---
name: nimbus-commands
description: >
  The bun scripts, CLI subcommands, and env-var overrides for developing, testing, building,
  packaging, and releasing Nimbus. Use when asking how to run a script, which coverage gate
  covers a subsystem, what env var overrides the LLM model, before a `bun add` (the
  dependency-safety pre-flight), or when wiring CI gates / drafting release commands. Faster
  than re-reading `package.json` — grouped by concern with rationale per gate.
---

# Nimbus Commands Reference

Resolution order for ambiguous commands: `package.json` `scripts` is authoritative if a script name conflicts with the table below. Run `bun run` (no args) to list the live workspace scripts.

## Develop

```bash
bun install                     # install all workspace deps
bun run typecheck               # tsc --noEmit across all packages
bun run typecheck:tests         # packages/{gateway,ui}/test/** — NOT in any tsconfig include, so `typecheck` is blind to them (#1038); ratchets against docs/structure-audit/typecheck-tests-baseline.json
bun run typecheck:tests:update-baseline   # rewrite that baseline — needed both when adding debt AND when paying it down (the ratchet fails on an unbanked improvement)
bun run lint                    # Biome — format + lint
bun run lint:fix                # auto-fix
bun run dev-doctor              # contributor env health (Bun version, node_modules, Rust, gcloud, libsecret on Linux)
```

## Verify against CI, not just locally

```bash
bun run verify:docker           # manifest fast-tier gates inside oven/bun:1.4 at /src — kills the "green locally because of a path exclusion / OS difference" class
bun run verify:docker --full    # + build, test:ci, coverage floor   (--rebuild refreshes the cached image)
bun run verify:docker --changed # ONLY the tests your branch touched, in the CI Linux image — the fast way to reproduce a Linux-only test failure (NOT a substitute for --full)
bun run verify:pr               # reads the PR's real check state via gh; a conflicted or still-pending PR is never reported green
bun run audit:platform-test-gaps # advisory (in preflight:fast): names tests in your diff that CANNOT run on your OS — skipIf(platform) is invisible locally
bun run audit:lane-census --check # GATE form (in preflight:fast + _structure.yml, read-only): an unmatched `item` read (every type in SQL or in a list such as `const X_TYPES = [...]`, every SQL `json_extract` and bracket-indexed `meta[...]`/`metadata[...]` read; accessor-helper and dotted reads are NOT collected) needs a writer, a verified `// lane-census:` annotation, or a counted exemption; plain `audit:lane-census` is report mode and rewrites docs/structure-audit/index-lane-census.json
```

## Test

```bash
bun test                                  # all unit tests (workspace + scripts/)
bun run test:scripts                      # only scripts/**/*.test.ts (regen-slo, structure-audit, package-linux-installers, nimbus-verify)
bun run test:coverage                     # gateway + CLI tests with --coverage
bun run test:integration                  # integration suite
bun run test:e2e:cli                      # E2E CLI scenarios

cd packages/ui && bunx vitest run                     # UI components (Vitest, separate runner)
cd packages/ui && bunx vitest run --coverage          # UI with coverage

bun run test:ci                           # the TEST SUITE only — same sequence as .github/workflows/_test-suite.yml
```

**`test:sandbox` is not a script in this repository any more.** The per-connector sandbox
contract suite — each connector's `test/sandbox.test.ts`, gated on `NIMBUS_TEST_HARNESS`, whose
`runSandboxContractTests` probe opens a **real** connection to the connector's first declared
`permissions.network` host — left with the connectors in #1347 (2026-08-27). `bun run test:sandbox`
now lives in [nimbus-agent/nimbus-mcp-servers](https://github.com/nimbus-agent/nimbus-mcp-servers),
still opt-in and outside every CI gate.

## Pre-flight (what to actually run before pushing)

**`test:ci` is not the full gate set — `preflight` is.** `test:ci` is `bun scripts/run-tests.ts`: the test suite and nothing else. `preflight` is `bun scripts/preflight.ts`, which drives the gate manifest in `scripts/lib/preflight-gates.ts` (a `fast` tier and a `full` tier; `CI_ONLY_GATES` lists what preflight intentionally skips). Running only `test:ci` is the historical #1 cause of PRs that fail on gates the author never ran locally.

```bash
bun run preflight                         # full CI parity — every gate in PREFLIGHT_GATES
bun run preflight:fast                    # the fast static gates (~2-3 min); catches most PR failures
```

Derive gate commands from `PREFLIGHT_GATES` rather than retyping them — several gates are no-ops without their exact flags (`audit:any` without `--check` always exits 0). Depth: the `nimbus-preflight` skill.

## Coverage gates (enforced in CI)

**What actually enforces these floors is `bun run audit:coverage-scopes`** — it reads the merged
`coverage/lcov.info` and asserts each scope's aggregate line coverage over its *non-exempt* files
(same exemption registry as `audit:coverage-floor`). It runs on Linux in `_test-suite.yml`
immediately after the floor gate, and costs no extra test run.

The `test:coverage:*` scripts below run each scope's tests and **do not enforce a threshold**,
despite their `--coverage-threshold-lines=N` argument. Two independent reasons, both verified on
Bun 1.3.14:

1. `--coverage-threshold-lines` is not a Bun flag (`bun test --help` lists only `--coverage`,
   `--coverage-reporter`, `--coverage-dir`) and Bun ignores unknown flags silently.
2. `bunfig.toml` sets `[test] coverage = false`, which suppresses collection outright — even an
   explicit `--coverage --coverage-reporter=lcov --coverage-dir=X` writes no lcov under it.

The percentages in the list below are therefore the floors `audit:coverage-scopes` enforces, not
something the adjacent command checks — with one exception: `test:coverage:health` has no scope in
`SCOPE_GATES` (there are 23 scopes), so its 85% is enforced by nothing beyond the per-file
`audit:coverage-floor` ratchet. The commands remain useful for running a scope's tests locally;
CI no longer runs them. Their per-area `Coverage — <area>` jobs were removed on 2026-10-17 (12 per
PR, ~30 per push, re-running tests the suite had already run), and the only work they did that the
suite does not moved with them: the sandbox helper build, its `cppcheck
--error-exitcode=1` and its sandbox tests now run in the Linux `integration` job, and the Windows
helper's `--check-caps` probe in the Windows `unit-coverage` job.

```bash
# Engine + agents
bun run test:coverage:engine          # ≥85% (engine)
bun run test:coverage:agents          # ≥80% (built-in agents)

# Vault + security-adjacent
bun run test:coverage:vault           # ≥90% (vault)
bun run test:coverage:extensions      # ≥85% (extension registry + manifest + verify + T2 PR 3 auto-update)
bun run test:coverage:sandbox         # ≥80% (platform/sandbox/ — T2 PR 1)

# Sync + rate limiting
bun run test:coverage:sync            # ≥80% (sync scheduler)
bun run test:coverage:rate-limiter    # ≥85% (per-provider rate limiter)

# Index + people graph + embeddings
bun run test:coverage:people          # ≥80% (people graph + cross-service linker)
bun run test:coverage:embedding       # ≥80% (embedding)

# Workflow + watcher
bun run test:coverage:workflow        # ≥80% (workflow runner + store)
bun run test:coverage:watcher         # ≥80% (watcher engine + store + anomaly stub)

# Phase 3.5 — observability + portability
bun run test:coverage:db              # ≥85% (verify, repair, snapshot, health, metrics, latency buffer)
bun run test:coverage:health          # ≥85% advertised (connectors/health.ts) — no scope enforces it; see above
bun run test:coverage:config          # ≥80% (config loader, profiles, env overrides)
bun run test:coverage:telemetry       # ≥85% (telemetry collector — payload safety gate)
bun run test:coverage:doctor          # ≥80% (nimbus doctor)
bun run test:coverage:tui             # ≥80% (packages/cli/src/tui)

# Phase 4 WS4 — release infrastructure
bun run test:coverage:updater         # ≥80% (updater state machine + manifest fetcher)
bun run test:coverage:lan             # ≥80% (lan-crypto, lan-pairing, lan-rate-limit, lan-rpc, lan-server)
bun run test:coverage:perf            # ≥80% (perf bench harness)

# Phase 5 T4 — CI/CD data layer
bun run test:coverage:metrics         # ≥80% (DORA calculators + IPC)
bun run test:coverage:preflight       # ≥80% (preflight calculator + IPC + HTTP + github-sync mergeable enrichment)
bun run test:coverage:deployment      # ≥80% (post-deploy annotation calculator + HTTP write surface)
bun run test:coverage:security        # ≥80% (security/ + security-rpc + e2e)

# UI Vitest gate
cd packages/ui && bunx vitest run --coverage   # ≥80% lines / ≥75% branches
```

## Build + clean

```bash
bun run build                   # all packages
bun run build:debug             # debug build w/ sourcemaps (also: scripts/{linux,windows}/build-debug.{sh,ps1})
bun run build:release           # production build       (also: scripts/{linux,windows}/build-release.{sh,ps1})
bun run clean                   # remove all build outputs
bun run clean-deep              # workspace-aware deep clean (root + per-package node_modules + bun.lock)
```

## Security audits

```bash
bun audit --audit-level high
bun run audit:high              # same; root script alias
# what CI's blocking step runs: also passes over advisories with an OPEN row in accepted-advisories.ts.
# Read the arguments first and audit only if that succeeded, so a registry that cannot be read never
# degrades into a plain audit run.
ignore_args=$(bun scripts/structure-audit/advisory-ignore-args.ts) &&
  bun audit --audit-level high $ignore_args
bun run audit:advisories        # needs network; every live advisory must have a current row (CI runs it right after)
```

The plain `bun audit --audit-level high` above still reports an advisory the registry has accepted, which is
the honest local answer. CI's step adds the registry's `--ignore=<GHSA>` arguments, one per open row; see
`docs/security-hardening.md` § Accepting an advisory that has no fix.

## Structure audit (Phase 4 B3)

```bash
bun run audit:structure                 # full pack via orchestrator → run-<ts>.json
bun run audit:boundaries                # dep-cruiser: D1 cross-pkg / D2 cycles / D3 PAL leakage, run by
                                        # scripts/structure-audit/check-boundaries.ts, which pins its
                                        # TypeScript 6 and FAILS an inert cruise (uncruised gateway/cli/ui
                                        # sources, missing edges, a rule that matches nothing); never
                                        # run `depcruise` bare, since it can skip every .ts file and pass
bun run audit:coverage-floor                 # per-file floor: ≥85% line / ≥80% branch (with ratcheting baseline)
bun run audit:coverage-floor:build-lcov      # per-package bun test + lcov merge (reproduces CI input for the floor gate)
bun run audit:coverage-floor:update-baseline # raise must-raise watermarks + drop must-remove entries
bun run audit:dead-code                 # knip unused exports / orphan files (D7)
bun run audit:duplication               # jscpd token duplication (D6)
bun run audit:exclusion-parity               # sonar.coverage.exclusions <-> local registry drift check
bun run audit:any                       # D8 any-count print
bun run audit:copied-functions          # no new copy of a function in another file of the package (--update after a clean-up)
bun run audit:file-size                 # new files < 500 lines; baseline files never grow (--update after a split)
bun run audit:split-privacy             # a split folder X/ is imported only via its facade X.ts, its own folder and tests
bun run audit:invariants                # static invariant complement D10–D61 (spawn rule, vault-key allow-list, SQL writes, federation/identity/team-vault gates, policy, chatops, preflight, tribal, connector writes, share, egress dispatch chokepoint, exec runConfined, computer-use actuation/driver/lane, remote-VLM constructor + media_grant table, fleet and push ClientKinds, extension self-role sentinel + run-grant table + grant writers (D33(a)–(c)), toolgen brokered-fetch literal/generated-manifest/vault-key-prefix confinement, full-SQLite init before any bun:sqlite Database construction, listener-registry registration, and D25's hidden connector spawns) — derive the range from `check-nimbus-invariants.ts`; see CLAUDE.md § Security Invariants
bun run audit:openapi-drift             # OpenAPI ↔ HTTP_ROUTES drift (Phase 5 T4 PR 1)
bun run audit:trust-snapshot            # baked trust-feed snapshot verifies against the baked root; module = generator output (offline, preflight:fast + _test-suite.yml); --live compares with the live feed (daily, release-channel-drift.yml)
bun run trust:refresh-snapshot          # regenerate packages/gateway/src/extensions/trust/trust-snapshot.ts from the live feed (verified, refuses rollback/equivocation); run before a release when the feed moved

bun scripts/structure-audit/count-any-usage.ts --check     # D8 CI gate (fails on regression OR reduction without --update)
bun scripts/structure-audit/count-any-usage.ts --update    # rewrite docs/structure-audit/any-baseline.json

bun run audit:doc-refs                  # doc-ref drift (broken markdown links + backtick paths) across
                                        # CLAUDE/GEMINI, all of docs/ and .claude/{commands,agents}/*.md.
                                        # Excluded, each with a reason in the script: docs/CHANGELOG.md,
                                        # docs/changelog.d/, docs/roadmap.md, docs/ci-secrets.md,
                                        # docs/structure-audit/baseline.md. Links to a `#section` are checked in
                                        # all of them but the dated record, and in the documentation site
bun run audit:workflow-run-triggers      # workflow_run upstreams must be write-access-only (pwn-request premise)
bun run audit:workflow-lint              # workflow YAML validity + column-0 heredoc escapes + `bash -n` on every
                                         # bash body + every job with `steps:` declares `timeout-minutes` + every
                                         # app token names its permissions
bun run audit:readme-cli                 # every `nimbus <cmd>` in docs/README.md, docs/cli-reference.md and docs/cli/ is
                                         # a registered command (docs/roadmap.md is deliberately not gated)
bun run audit:status-drift               # doc status surfaces vs canonical I<N>/V<N>, plus three derived claims:
                                         # the I13 write-route surface (incl. the two skills), I7 allowlist size,
                                         # the I17 LAN-admitted set
```

Tracked baselines: `docs/structure-audit/{any-baseline.json,baseline.md,coverage-baseline.json,typecheck-tests-baseline.json,index-lane-census.json,ci-latency-baseline.json,bypass-actors-attestation.json}`. `churn-90d.json`, `db-run-census.json` and `jscpd-report.json` are written to the same directory at run time and are git-ignored.
CI gate (reusable workflow): `.github/workflows/_structure.yml`.

## Mutation testing (dev-only, advisory — True Coverage Sub-project C)

StrykerJS, configured for `engine/executor.ts`, `engine/executor/hitl-required.ts` and `engine/tool-output-envelope.ts` only. Advisory, not a blocking CI gate; run it to find weak assertions in well-covered code.

```bash
bun run mutation          # stryker run — full configured scope (stryker.conf.*)
bun run mutation:diff     # scripts/mutation/run-mutation.ts --diff — only files changed vs origin/main…HEAD
```

`mutation:diff` is the per-PR mode: it diffs gateway-src files against the `origin/main` (fallback `main`) merge-base and mutates only those, so a focused change doesn't trigger a whole-package mutation run. Security-core has a tracked baseline; the 100%-pinned `executor.ts` / `tool-output-envelope.ts` are the ideal first substrate.

## Headless packaging + installers

After compiling gateway + CLI to `dist/`:

```bash
bun run package:headless                            # bundle headless gateway + CLI
bun run package:installers:linux -- --version 0.1.0 --rpm # Linux .deb + tarball + AppImage, and with --rpm an .rpm (needs rpmbuild)
```

Optional: set `NIMBUS_EMBEDDING_MODEL_DIR` (or pass `--embedding-model-dir`) to embed pre-downloaded MiniLM weights in the bundle.

**Native installers + package-manager channels** (driven by CI on release tags, not local bun scripts):

- macOS `.pkg` — `scripts/package-macos-installer.sh`; Windows `.msi` — `scripts/package-windows-installer.ps1`.
- Package-manager manifests are generated from `scripts/release/`: `package-manager-manifests.ts` (Homebrew formula + Scoop manifest), `winget-manifest.ts` (`NimbusAgent.Nimbus`), `linux-repo-config.ts` + `rpm-spec.ts` (hosted GPG-signed apt/yum repo at `nimbus-agent.github.io/linux-repo`).
- Signing helpers: `scripts/sign/sign-{macos.sh,windows.ps1}`, `scripts/sign-linux-gpg.sh`, `scripts/sign-ed25519.ts` (updater manifest). macOS Developer ID (Phase 9 slice 7a): `scripts/sign/sign-macos-bun.sh` (CLI + gateway, Bun JIT entitlements), `sign-macos-app.sh` / `sign-macos-desktop.sh` (the desktop app, inside-out, notarized); the outcome depends on which of the seven `APPLE_*` secrets the `release` environment holds: none → everything stays unsigned (ad hoc binaries, unsigned app) and the leg passes; only one of `APPLE_CERT_P12_BASE64` / `APPLE_TEAM_ID` → `macos_refuse_partial` fails the keychain setup; the certificate without `APPLE_NOTARY_ID` / `APPLE_NOTARY_PASSWORD` → the signers refuse to sign without notarizing and the macOS leg fails; all seven → sign, notarize, staple. `sign-windows.ps1` signs with `signtool` only when `WINDOWS_CERT_PFX_BASE64` and `WINDOWS_CERT_PASSWORD` are both set; otherwise it prints `signing skipped` and exits 0. Windows signing is deferred (owner 2026-12-11), so it stays off while the `release` environment lacks those two secrets.
- End-user install matrix (brew/scoop/winget/apt/yum + native installers + verification) is documented in **[`docs/install.md`](../../docs/install.md)** — the canonical source; keep it in sync when a channel changes.

## Desktop app (Phase 9)

```bash
bun run desktop:stage                  # stage the compiled gateway, CLI and sidecars into packages/ui/src-tauri/binaries/
bun run desktop:stage -- --dev         # build host binaries first (local dev)
bun run desktop:stage -- --verify      # check the staged layout (the PR-time `pr-quality-desktop-stage` job)
```

- CI builds and publishes it, never a local script: `release-desktop.yml` (four targets after each Release; `publish-desktop` attaches `nimbus-desktop-*`, `SHA256SUMS-desktop` and `desktop-latest.json` for stable tags), `publish-desktop-channels.yml` (Homebrew cask + winget, latest release only), `publish-linux-repo.yml` (desktop deb/rpm into apt/dnf), the `desktop-{windows,macos,linux}-upgrade-smoke.yml` smokes, and the dispatch-only `desktop-macos-signing-check.yml`.
- To publish an existing tag's desktop files: dispatch `release-desktop` with `tag_name: vX.Y.Z`.
- Owner's manual pass: [`docs/release/manual-smoke-desktop.md`](../../docs/release/manual-smoke-desktop.md).

## CLI subcommands (reference)

These are runtime CLI commands, not bun scripts.

### Phase 3.5 — query, config, profile, diag, doctor, db, telemetry

```bash
nimbus query --service github --type pr --since 7d --json
nimbus query --sql "SELECT title FROM item WHERE pinned = 1" --pretty
nimbus config get <key> / set <key> <value> / list / validate / edit
nimbus catalog [agents|connectors] [--json]  # agents (shown/hidden per [agents] show/hide + pack visible; presentation only) and connectors
nimbus pack list [--json]                      # bundled packs available + installed ones (active profile)
nimbus pack show <id> | --file <path> [--json] # the exact approval prompt, no install
nimbus pack install <id> | --file <path>       # TTY only, no --yes; HITL `pack.install`; --file refused in a production build
nimbus pack remove <id>                        # no prompt; "not installed" is not an error
nimbus profile create <name> / list / switch <name> / delete <name>
nimbus diag [--json]
nimbus diag slow-queries [--limit N] [--since <duration>]
nimbus doctor
nimbus db verify
nimbus db repair --yes                        # --yes is required; no preview, run `db verify` first
nimbus db snapshot
nimbus db restore <snapshot>
nimbus db snapshots list / backups list
nimbus db snapshots prune --yes [--keep-last N]
nimbus telemetry show
nimbus telemetry disable
nimbus serve [--port 7474]
nimbus connector history <name>
nimbus connector reindex <name> [--depth <metadata_only|summary|full>]
```

### Phase 4 WS3 — Data Sovereignty

```bash
nimbus data export --output <path.tar.gz> [--passphrase <pw>] [--no-index]   # without --passphrase: hidden prompt (twice), or stdin when piped
nimbus data import <path.tar.gz> [--passphrase <pw> | --recovery-seed <mnemonic>]   # with neither: hidden prompt, or stdin when piped
nimbus data delete --service <name> [--dry-run] [--yes]
nimbus audit verify [--full] [--since <id>]
nimbus audit export --output <path.json>
```

### Search quality

```bash
bun run bench:search-quality             # 50 known-answer questions over the demo data, real model, one score
bun run bench:search-quality --misses    # also lists the questions whose answer was not first
```

Not in CI. Run it before and after a change to ranking, chunking or the embedding model. Set
`NIMBUS_EMBEDDING_MODEL_DIR` to a folder that already holds the model to avoid the download.

### Phase 4 B2 — Perf bench

```bash
nimbus bench --surface S2-a --runs 5 --corpus small --gha
nimbus bench --all --reference        # interactive protocol confirmation required
```

### Phase 4 WS4 — Release infrastructure

```bash
# Auto-update
nimbus update --check                  # exit 1 if newer available
nimbus update [--yes]                  # install.sh/install.ps1 install: verify the release script (Ed25519 SHA256SUMS.sig), run it; other copies: refused
                                       # Homebrew, Scoop: asks, then runs brew upgrade / scoop update (update/manager-update.ts)
                                       # desktop install: asks, then the app updates itself, the gateway and the CLI (update/desktop-update.ts)
nimbus desktop                         # start the installed desktop app (Phase 9 slice 5c-1); exit 1 + download page if none

# Desktop perf surfaces (need a built app, else skipped as stubs; quit any running Nimbus app first, or the launch hands over to it and the run fails)
NIMBUS_BENCH_DESKTOP_APP=<app executable> nimbus bench --surface S3|S5 --gha

# LAN remote access
nimbus lan [status]                    # default; enabled / pairing-open / listen addr
nimbus lan open                        # open a 5-min pairing window (the server itself needs [federation] enabled)
nimbus lan close                       # close the pairing window
nimbus lan peers                       # list paired peers
nimbus lan grant <peerId>              # records a write flag; it unlocks nothing today
nimbus lan revoke <peerId>
nimbus lan remove <peerId>
```

### First run

```bash
nimbus init [--no-sync]                          # index the git repo in the CWD — no credentials, no API key, no LLM
nimbus wow [--steps 1..6] [--no-proof] [--json]  # guided tour of whatever the gateway has indexed, closing on the locality panel
nimbus demo [--no-tour] | nimbus demo stop | nimbus demo reset   # seeded synthetic org in an isolated demo root (I41); tours three briefs
nimbus connector detect [--json] [--source gh|aws|kubectl|gcloud]... [--replace] [--project <id>]   # reuse logins you already have
```

Appends a `[[filesystem.roots]]` block to `nimbus.toml` (never rewrites; backs up to `nimbus.toml.bak`), starts the Gateway, syncs the `filesystem` connector, then prints a real `file:line` from your own repo to try with `nimbus why`. On a TTY, after that, offers to run `nimbus wow` right away; every run that indexed and found a target — TTY or not, "yes" or "no" — also sees `nimbus wow` named as the closing `Try it:`/`Next:` block's last line, and a failed tour never changes `init`'s own exit code. Idempotent.

### Phase 5 T3 — Team Intelligence built-in agents

```bash
nimbus expert <topic-or-file>             # IPC: agents.expert;  emits expert.briefReady
nimbus impact <file-or-PR-url>            # IPC: agents.impact;  emits impact.briefReady
nimbus catchup [--since <duration>]       # IPC: agents.catchup; emits catchup.briefReady
```

The notification prefix is the **agent** name, not `agents.` — `expert.briefReady`, not `agents.expert.briefReady`.

### Spine S1 — implicit-knowledge triad

```bash
nimbus why <ref> [--line <n>] [--peek] [--json]                                    # IPC: agents.why / agents.whyPeek
nimbus glossary [<term>] [--limit <n>] [--json] [--refresh | --rebuild [--yes]]    # IPC: agents.glossary; passes via glossary.refresh/rebuild
nimbus decisions [--since <dur>] [--service <name>] [--min-confidence <0..1>] [--explain] [--json] [--refresh | --rebuild [--yes]]
```

The `USAGE` constant in each command file (`packages/cli/src/commands/{glossary,decisions}.ts`) is canonical — copy it, do not reassemble it from the flag parser. `nimbus glossary` **hard-rejects** an unrecognised flag rather than ignoring it. `--refresh`/`--rebuild` drive a long-running, write-class pass (`glossary.*` / `decisions.*`), are mutually exclusive, and `--rebuild` needs `--yes`; both namespaces are LAN-forbidden and not Tauri-exposed.

### Spine S1 — ownership graph

```bash
nimbus owners [<path>] [--service <name>] [--json] [--refresh]    # IPC: agents.ownership; pass via ownership.refresh
```

The `USAGE` constant in `packages/cli/src/commands/owners.ts` is canonical. `nimbus owners` also **hard-rejects** an unrecognised flag, and `<path>`/`--service` are mutually exclusive. See the note below on why the hard-reject matters for this family. `--refresh` drives a long-running, write-class derivation pass (`ownership.refresh`) — unlike glossary/decisions there is **no** `--rebuild` counterpart (the pass already clears and re-emits every edge wholesale each run, so a rebuild would be a synonym for refresh) and the RPC takes **no parameters at all**. The `ownership` namespace is LAN-forbidden and not Tauri-exposed; the read-only `agents.ownership` is exposed on both, like every other agent.

### Spine S1 — risk and contribution briefs

```bash
nimbus pre-mortem <epic-ref> [--service <name>]... [--json] [--refresh] [--repropose]   # IPC: agents.premortem
nimbus negotiate [--since <duration>] [--person <id>] [--json]                          # IPC: agents.negotiate
```

`USAGE` in `packages/cli/src/commands/{pre-mortem,negotiate}.ts` is canonical. Both **hard-reject** an unrecognised flag, for the same reason `owners`/`glossary` do and it matters more here: a dropped `--persn` returns *your own* contribution brief in answer to a question about someone else, and a dropped `--srevice` silently re-derives the affected-service set — wrong answers that look like right ones. `<epic-ref>` is **Jira-only** (`PROJ-120` or `jira:PROJ-120`); `--since` on `negotiate` defaults to `90d` and caps at `365d`.

### Spine S1 — bucketed time series

```bash
nimbus stats <metric> --service <id> [--window 90d] [--bucket 1w] [--json]   # IPC: metrics.stats
```

Metrics: `deployment-frequency`, `lead-time`, `change-failure-rate`, `mttr`, `pr-merges`, `incidents-opened`. This is the **disjoint-bucket** counterpart to `nimbus metrics dora`, which returns one scalar over one window — not a rolling window. Durations accept `w d h m s ms` and are parsed **CLI-side**: `metrics.stats` receives resolved integers, deliberately, because both gateway-side parsers are narrower than this command's own `1w` default (`ipc/metrics-rpc.ts` takes `d|h` only; `index/item-list-query.ts` has no `w`). Do not "simplify" by forwarding the raw string.

### Spine S1 — negation predicates and devil's advocate

```bash
nimbus query --service github --type pr         --not-touching '<glob>' [--explain]
nimbus query --service github --type deployment --no-downstream-incident  [--explain]
nimbus people list --not-reviewed --since 7d                              [--explain]
nimbus ask "<question>" --devil        # argue against the answer before giving it
```

Each predicate **refuses** — exit `1` with a structured `missing_substrate` document — rather than answering from an unpopulated substrate, because for a negation a *missing* row produces a result instead of costing one. The same three predicates exist on the gateway engine (reached by `nimbus ask`, and by the desktop/VS Code surfaces sharing its engine) and on the MCP server, but **the guarantee is unequal on purpose**: refusals are structural on both, exclusion counts are appended only on the engine surface. Two bounds worth knowing before you rely on them: an external MCP client's model can report rows and silently drop "12 excluded", and with `[llm].prefer_local = true` the local router has **no tool-calling support at all**, so the predicates are unreachable on that path — a local-only user gets them through the CLI or an MCP client, never through `nimbus ask`.

### v0.1.1 CLI batch and the on-call push (2026-09-10 → 2026-10-02)

```bash
nimbus changelog [--service <name>] [--since <duration>] [--format markdown|slack|plain] [--json]   # IPC: agents.changelog
nimbus standup [--since <duration>] [--format markdown|slack|plain] [--json]                        # IPC: agents.standup
nimbus security [<target>] [--service <id>|--repo <repo>|--team <owner>] [--severity <level>] [--limit <n>] [--include-suppressed] [--json]   # IPC: agents.security (scan/help/triage are reserved words)
nimbus posture [<target>] [--severity <level>] [--limit <n>] [--json]   # IPC: agents.posture ([posture.target.<id>], else a Wiz account, else the cluster context; GuardDuty's threats and Security Hub's findings need [aws_security] guardduty / security_hub = true)
nimbus supply-chain <owner/name|service|release file> [--json]   # IPC: agents.supplyChain (repositories listed in [supply_chain] repos)
nimbus access unused [<policy|user|role|group>] [--json]         # IPC: agents.accessReview (needs [access_review] aws = true)
nimbus incident security <id> [--since <1h..90d>] [--json]       # IPC: agents.securityIncident (FireHydrant, PagerDuty, Jira, Wiz, GuardDuty, GitGuardian or Okta event id)
nimbus access draft <policy> [--only <permission>]... [--json]   # IPC: access.draft (terminal only; three approvals; [[access_review.terraform]])
nimbus deps update [<pkg>] [--service <id>] [--offline] [--json]   # IPC: agents.depsUpdate (≤5 github.deps.read searches, I66; --offline makes none)
nimbus oncall [--incident <item-id>] [--service <name>] [--since <duration>] [--format markdown|slack|plain] [--json]   # IPC: agents.oncall
nimbus oncall pushed [list] [--json] | nimbus oncall pushed <incident-id> [--retry] [--json]       # IPC: oncall.pushedList/pushedGet/pushedRetry
nimbus tail [--filter connector,watcher,sync,extension,hitl,oncall] [--json]                       # follow-only gateway event stream
nimbus explain last [--json]                                                                       # IPC: ask.explainLast — the newest of the last 10 asks
nimbus notifications status|test [--json]                                                          # IPC: notifications.status / .test — OS toast backend + one fixed-text test toast
```

`USAGE` in each `packages/cli/src/commands/<name>.ts` is canonical. `oncall pushed` reads briefs the
default-off `[oncall.push]` stored; the `oncall.*`, `ask.*` and `demo.*` namespaces are LAN-forbidden
and off the Tauri allowlist.

### Index maintenance

```bash
nimbus index add <path>
nimbus index reembed --model <id> [--service <s>] [--item-type <t>] [--dry-run | --yes] [--json]   # local recompute
nimbus index rebody --dry-run                                 # per-service pending body_complete = 0 counts; no network call
nimbus index rebody --service <name> --yes [--limit N] [--json]
nimbus index regraph [--json]                                 # re-run the graph populator over existing rows; idempotent
nimbus index health [--stale-days N] [--json]                 # index QUALITY: per-connector embedding coverage, staleness, 0-100 score
```

**`rebody` is not a local recompute.** It clears a connector's sync watermark and lets the sync run from scratch — real outbound API traffic against the owner's credentials and rate-limit quota. Neither `--dry-run` nor `--yes` ⇒ it makes no IPC call at all and just prints the plan. Depth: the `nimbus-index-body-depth` skill.

### Phase 5 T4 — CI/CD data layer

```bash
nimbus metrics dora --service <id> [--since 30d] [--json]   # four DORA metrics from the local index
nimbus deploy preflight --service <id> --target-ref <ref> [--mode warn|block|off] [--json]   # pre-deploy index check
nimbus deploy annotate --service <id> --sha <sha> --target-ref <ref> --env <env> --status <success|failure|cancelled|in_progress> --started-at <ms> [--finished-at <ms>] [--provider <github-actions|gitlab|jenkins|circleci|bitbucket|other>] [--workflow-url <url>] [--run-id <id>] [--job-id <id>] [--json]   # POST a deployment event to the local HTTP write surface
```

**Vault keys for the HTTP write surface:**

```
http_api.deployment_token   # Bearer token required for POST /v1/deployments; set via `nimbus vault set http_api.deployment_token`, which prompts for the value (CLI-only). Without it, the HTTP write surface refuses all POSTs with 503 (write_surface_disabled).
```

### Phase 5 — security audit follow-ups

```bash
nimbus security scan [--json]   # local credential-hygiene scan over already-indexed content.
# IPC: security.scan — CLI-only; NOT in Tauri ALLOWED_METHODS (I7); FORBIDDEN_OVER_LAN (I5).
# Read-only; never fetches new content; emits no full secrets in output/logs/audit.
```

### Phase 5 T6 — Forensic + hybrid embedding

```bash
nimbus index reembed --model <id> [--item-type <key>] [--service <name>] [--limit N] [--batch-size N] [--dry-run] [--yes] [--json]
# Selective re-embedding to a target model. v1 models:
#   openai:text-embedding-3-small  (1536-dim; needs vault key openai.api_key)
#   Xenova/all-MiniLM-L6-v2        (384-dim; local, no key required)
# Exit codes: 0 = run completed (any skips; rerun is idempotent), 1 = fatal abort.
# IPC: index.reembed / index.reembedCancel — CLI-only (not in Tauri allowlist; FORBIDDEN_OVER_LAN).
```

### Phase 5 T2 PR 3 — Extension auto-update

```bash
nimbus extension update [<id>] [--check] [--to <version>] [--json]
# --check: force registry poll + list. <id>: apply cached bump via HITL.
# --to <v>: override target (forward or backward; backward fires extension.downgrade).
# Exit 0 on success, 1 on apply failure (stderr hint when reason has one).
# IPC: extension.checkForUpdates / extension.update — CLI + Tauri allowed (ALLOWED_METHODS),
# FORBIDDEN_OVER_LAN (I5).

nimbus extension downgrade <id> --to <version> [--json]
# Thin wrapper around extension.update; the <version> must already exist
# under <extRoot>/<id>/_prev/<version>/ (a prior swap saved it). Fires the
# extension.downgrade HITL action type.

# nimbus.toml knob:
#   [extensions].update_check_interval_hours = 24    # integer in [1, 168]; default 24
```

### S3 extension runtime (PRs 1–4, 2026-10-11 → 2026-10-17; invariant I43)

```bash
nimbus extension approve <id> [--model] [--network <a,b|none>]  # TTY only, no --yes; HITL `extension.run`; writes V70 extension_run_grant
# --model also offers its tools to the engine agent as <serviceId>__<tool> (local owner only, each call
# behind the I42 prompt; shared org lockoff `user_mcp_model_access`). Every approval states the WHOLE
# grant: re-approving without --model turns model access off,
# and without --network grants the whole declared network.
nimbus extension revoke <id>              # withdraw the grant; stops the extension if running
nimbus extension rehash <id> [--yes]      # adopt the on-disk tree digest as trusted (HITL, like install)
nimbus extension list [--json]            # every extension, with its runState
nimbus extension info <id>                # one extension; runState: disabled | no_grant | grant_stale | ready | running
nimbus connector tools <serviceId> [--json]  # the full service id approve printed, e.g. ext_com_example_x; starts it on first use
nimbus connector call <serviceId> <tool> [--input <json>]  # every call behind the I42 prompt; exit 0/1/2 = ran/failed/refused
nimbus connector writes enable <service> [--wave 2|3|4]  # owner opt-in for MODEL connector writes (off by default; asks you); exit 0 ok / 2 usage or refused
nimbus connector writes disable <service>   # no approval; idempotent
nimbus connector writes status [--json]     # eligible services + whether policy connector_write_model_access allows
# IPC: connector.writesEnable / writesDisable / writesStatus - CLI-only, FORBIDDEN_OVER_LAN, not on the Tauri allowlist.
# IPC: extension.approveRun / extension.revokeRun — CLI-only, FORBIDDEN_OVER_LAN, not on the Tauri allowlist.
# nimbus.toml knob:
#   [extensions] runtime = true   # default; false runs no extension and approve refuses
#                                 # ERR_EXTENSION_RUNTIME_DISABLED (read once at gateway boot)
```

### Phase 6 Slices 1+2+5 — Team federation

```bash
nimbus team discover                                  # mDNS-discover peers on the LAN
nimbus team pair <host> <code>                        # out-of-band pair with a peer using its code
nimbus team namespace publish <name> --type T --service S [--tag T]   # publish a shared scoped namespace
nimbus team namespace grant <ns> <peerId> <role> [--standing]         # grant a peer RBAC on a namespace
nimbus team namespace revoke <ns> <peerId>
nimbus team query <ns> <peerId> "<purpose>"           # federated query against a peer's namespace
nimbus team who-knows <peerId> "<query>"              # content-free expertise routing
nimbus team listen                                    # show and answer everything colleagues (and the chat bot) ask you
nimbus team consent <requestId> approve|deny          # answer one request to read a namespace, or to erase, by its id

# Team Vault + delegated/quorum HITL (Slice 2)
nimbus team vault put <entry> <service> --secret key=value   # store a team-shared secret
nimbus team vault grant <entry> <peerId> <toolId>            # let a peer invoke a tool with the secret
nimbus team vault revoke <entry> <peerId> <toolId>
nimbus team vault list
nimbus team invoke <peerId> <entry> <toolId> --purpose "<why>" [--args <json>]   # team-credentialed invoke
nimbus team delegate <peerId> --scope kind:value --expires <seconds>             # delegate HITL approval
nimbus team delegations                               # list active delegations
nimbus team approve|deny <requestId>                  # answer one vote or delegated decision, in your own name; exit 1 = nothing waits
nimbus preflight approve|deny <requestId>             # answer one preflight request of a colleague
nimbus team audit <namespace> [--purpose "<why>"] [--since <unixMs>]   # merged cross-gateway audit timeline
nimbus team purge --user <externalId> [--yes]         # GDPR-purge a user across the team index (Slice 4)
```

### Phase 6 Slice 3 — Identity (SSO / OIDC) + SCIM

```bash
nimbus identity login                                 # OIDC device-code SSO sign-in
nimbus identity status
nimbus identity logout
nimbus identity bind <email> <peerId>                 # bind an IdP identity to a peer
nimbus identity unbind <peerId>
nimbus identity list-bindings <email>

nimbus scim status
nimbus scim set-token <token>                         # set the SCIM provisioning bearer (CLI-only)
nimbus scim list-users
nimbus scim deprovision <email>
```

### Phase 6 Slice 4 — Org policy + admin console

```bash
nimbus policy show                                    # current enforced (resolved) org policy
nimbus policy verify                                  # verify the pinned policy signature
nimbus policy sign <file.toml>                        # sign + apply a policy TOML (alias: push)
nimbus policy trust <pubkeyBase64>                    # pin the org-policy anchor pubkey
nimbus policy refetch                                 # re-fetch the org policy from its source

nimbus admin status                                   # admin-panel status
nimbus admin console                                  # print the admin console URL (bearer in URL fragment)
nimbus admin token                                    # print the bearer-resolver command (nimbus vault get)
```

### Phase 6 Slice 5 — ChatOps

```bash
nimbus chatops status                                 # bot connection + per-platform channel counts
nimbus chatops start
nimbus chatops stop
nimbus chatops test "<message>"                       # post a test message through the reply dispatcher (I23)
```

### Phase 6 Slice 8 + S1 — Share, recipes, and the egress ledger

```bash
nimbus share create <session-id> [--as-recipe]        # redacted, owner-HITL-gated, signed outbound share (I27)
nimbus share list | prune                             # list / prune share records
nimbus share inbox [--all]                            # inbound forwarded shares (8d)
nimbus share forward <contentHash> --to-peer <id>     # send a stored share, own or received, to a peer (8d)
nimbus verify-share <file|url> [--replay]             # verify signature/hash; --replay re-runs read-only tool calls (8c)
nimbus prove "<query>"                                # run a query + prove its outbound egress count is 0 (I29)
nimbus egress [verify] [--since <dur>] [--json] [--sign]            # egress report / offline BLAKE3-chain verify
nimbus egress prune (--before <ISO|epoch> | --older-than <dur>)    # HITL-gated retention; the sole egress_ledger mutation
```

### Phase 6 Slice 9 — Web clipper (owner-side control plane)

```bash
nimbus clip pair [--label <name>]                     # open the I30 pairing window; prints a 6-digit code (+ the gateway URL only when the HTTP sidecar is configured)
nimbus clip status                                    # minted clip tokens by label (never the token bytes)
nimbus clip revoke <label|--all>                      # revoke a paired browser
nimbus clip list [--tag <tag>] [--limit <n>] [--json]  # list indexed nimbus:web_clip items
nimbus clip delete <id|url> | --all [--yes]           # delete clips
```

The browser extension lives in the satellite repo `nimbus-agent/nimbus-web-clipper` and reaches the gateway over HTTP only (for example `POST /v1/clips`, `/v1/clips/pair/confirm`, `/v1/clips/related`).

### Spine S2 — local compute (all DEFAULT OFF; `exec.*` / `computer.*` / `media.*` / `fleet.*` / `toolgen.*` are LAN-forbidden and off the Tauri allowlist, except the two fleet reads `fleet.briefs`/`fleet.show`)

```bash
# Sandboxed code execution — invariant I33 / static D23. [code_execution] enabled = true.
# You approve the VERBATIM body (never a digest); no network at all, loopback included;
# CLI/owner-only — the LLM cannot invoke an execution.
nimbus exec (--code <src> | --file <path>) [--runtime <id>] [--allow-fs-read <path>]... [--allow-fs-write <path>]... [--timeout <ms>]

# HITL-gated computer use — invariant I35 / static D26. [computer_use] enabled + a non-empty
# allowed_lanes (enabled alone grants NO lane). `screen` is a config-forward name with an EMPTY
# kind set, so every kind proposed against it is refused out of envelope.
nimbus computer browser --origin <origin> [--origin <origin>]... [--script-origin <origin>]... [--max-actions <n>] [--timeout <seconds>]
nimbus computer terminal --cwd <dir> [--shell <id>] [--max-actions <n>] [--timeout <seconds>]
nimbus computer sessions
nimbus computer close <session-id>

# Multimodal understanding pass — resumable (V58 cursor). [multimodal] enabled + a per-root
# media_index, both false by default. Local whisper-cli transcription + local VLM captions.
nimbus media understand [--service <name>] [--modality image|av] [--since <days>] [--limit N] [--budget <bytes>] [--renditions|--originals] [--json]

# Per-artifact remote-vision consent — invariant I37 / static D27, schema V59 `media_grant`.
# IMAGES ONLY (an `av` grant is refused by the store AND ignored by the pass). Needs
# [multimodal] remote_vlm = "anthropic"|"openai"|"gemini" plus that vendor's existing
# [llm.remote.<vendor>] Vault key — the key alone grants nothing.
nimbus media allow-remote <itemId>... --vendor <name>
nimbus media allow-remote --service <name> --limit N --vendor <name> [--since <days>]   # --limit MANDATORY, capped at 500
nimbus media grants list
nimbus media grants revoke <itemId> [--vendor <name>]                                   # an item id is always required

# Overnight sub-agent fleets — invariant I38 / static D28. [fleet] enabled + at least one [[fleet.job]].
nimbus fleet <status|list|briefs|show|run|digest> [options] [--json]   # briefs [--limit N] [--job ID] [--subject KEY]; run <job> [--force]

# Runtime tool generation — invariants I39/I40 / static D29. [tool_generation] enabled = true.
nimbus tool create --description <text> --host <h> [--host <h>...] [--credential <host>=<token>]...
nimbus tool list [--json]
nimbus tool save <tool-id>                                   # standing approval: signed, survives a restart
nimbus tool run <tool-id> [--input <json>] [--json]          # saved tools only; exit 0/1/127 = executed/failed/refused
nimbus tool revoke <tool-id>
nimbus tool credential set <tool-id> <host> (--bearer <token> | --header <name> <value> | --basic <user> <pass>)
```

`allow-remote` refuses outright in non-TTY mode rather than defaulting to "no" — a piped `y` is not a confirmation. The escape hatch for a scripted/acceptance run is the `media.allowRemote` IPC method directly, which is owner-equivalent because it is LAN-forbidden and off the Tauri allowlist. Live-vendor status as of 2026-09-06: **Gemini verified end to end; Anthropic and OpenAI fixture-only.**

### MCP server mode

```bash
nimbus mcp-server                                     # run Nimbus as an MCP server over stdio (no subcommands)
```

## Environment-variable overrides

### Auto-update daemon (Phase 5 T2 PR 3)

```
NIMBUS_EXTENSIONS_DISABLE_AUTO_UPDATE=1  # hard-disable the polling daemon at Gateway init
```

### Multi-agent loop guards (Phase 4)

```
NIMBUS_MAX_AGENT_DEPTH=3              # sub-agent recursion limit (1–10; default 3); overrides [llm] max_agent_depth
NIMBUS_MAX_TOOL_CALLS_PER_SESSION=20  # sub-task cap per coordinator (1–200; default 20); overrides [llm] max_tool_calls_per_session
NIMBUS_ASK_MAX_STEPS=20               # agent step budget for nimbus ask / agent.invoke (1–64; default 20)
```

Precedence per key: env var (set and valid) > `[llm]` TOML key > default, resolved once at boot (`engine/agent-limits.ts`). Exceeding either coordinator cap makes `AgentCoordinator.run` throw a typed `AgentLimitError` (message prefix `ERR_AGENT_LIMIT_REACHED:`) before any sub-task of that batch is dispatched; it surfaces as the brief's `<agent>.briefError`, and no notification is sent. `agent.gasLimitReached` IS emitted, unicast to the `agent.invoke` caller, but only when the `NIMBUS_ASK_MAX_STEPS` step budget stops a turn while the model still wanted tools — the reply then also ends with a deterministic "may be incomplete" line.

### Release infrastructure (Phase 4 WS4)

```
NIMBUS_UPDATER_URL=<url>               # override update manifest URL (default: official endpoint)
NIMBUS_UPDATER_DISABLE=1               # disable auto-update entirely (only "1" counts; "true" is ignored)
NIMBUS_LAN_PORT=<port>                 # override LAN TCP listen port (default 7475)
NIMBUS_DEV_UPDATER_PUBLIC_KEY=<base64> # override embedded Ed25519 public key (tests only)
```

### LLM model selection

No environment variable selects a model or supplies an LLM key any more: `v5.0.0` removed the
`ANTHROPIC_API_KEY` / `OPENAI_API_KEY` fallback, and `v6.0.0` removed the inert `[llm]
classifier_model` / `remote_model` keys. (The OpenAI EMBEDDING runtime is the exception: it still
reads `OPENAI_API_KEY` before the Vault's `openai.api_key` — see `nimbus-embedding-routing`.) A cloud model is `[llm.remote.<vendor>] model`, read only
under a vendor table with `enabled = true` whose key is in the Vault. A bare id
(`claude-sonnet-4-6`) is prefixed with THAT vendor and an already-qualified one
(`anthropic/claude-sonnet-4-6`) is used as is (`toRouterModelId` in `engine/agent.ts`); the vendor
is never guessed from the model name's shape any more.

Local model ids are passed to the local router. With Ollama running on `http://127.0.0.1:11434`, set `[llm].local_model` to any pulled model name and `[llm].prefer_local = true`; `nimbus ask` can then answer open-ended questions from indexed context even when no remote classifier key is configured.

## Docs site

```bash
bun run docs:build                              # from repo root (workspace filter)
cd packages/docs && bunx astro build            # static build
cd packages/docs && bunx astro dev              # local dev server
```

## Release tags (publish triggers)

```bash
# @nimbus-dev/client (nimbus-agent/nimbus-client), the VS Code extension
# (nimbus-agent/nimbus-vscode), and the browser web clipper
# (nimbus-agent/nimbus-web-clipper) all release from their OWN standalone repos
# via release-please + OIDC trusted publishing, each with its own CI —
# NOT from a monorepo tag.
```

Extension author CI template: `docs/templates/nimbus-extension-ci.yml`.

## Dependency safety

Before suggesting any `bun add` (or `bun add -d`), run:

```bash
bun run check-package <name>
```

The script fetches metadata from `registry.npmjs.org` and prints author, maintainers, created date, version count.

**Do not propose `bun add`** if any of:

- Script exits with code `1` (package does not exist on npm)
- Script emits the `< 7 days old` warning (typo/slopsquatting risk)
- Author/maintainer is unfamiliar for a name resembling a well-known package (`expresss`, `lodahs`, `react-domm`)

When all three checks pass, include the package's published age and maintainer in your suggestion.

## `nimbus agent` (Phase 28 AD7b)

`nimbus agent install <claude-code|codex|cursor|vscode> [--scope user|project] [--dry-run] [--yes]` and
`nimbus agent uninstall <kit> [--scope user|project] [--dry-run] [--yes]` (`agent-kits/removal.ts`) and
`nimbus agent status [--json]`. Tests run on an in-memory machine
(`packages/cli/src/agent-kits/fake-env.test-helpers.ts`); never point a kit test at a real home directory.

`nimbus agent hook claude-code` is the pure `PreToolUse` hook the Claude Code kit installs (no gateway, fails open).

## S4 CLI surface (Phase 10, 17, 28; full syntax on the pages that `docs/cli-reference.md` lists)

```bash
nimbus approvals [show <id> | <id>]       # outside-agent proposals queue; approve one in a single owner step (AD2)
nimbus captures list|accept|reject|...    # the MCP capture sink (I28)
nimbus approve add|list|dismiss ...       # standing approval rules for one workflow write step (I55)
nimbus workflow save|run|resume|unschedule|export|import ...; nimbus schedule list   # deterministic + scheduled workflows
nimbus incident list|show|timeline|investigate|remediate|undo|postmortem|update|runbook|findings|debt ...
nimbus audit replay <id>; nimbus audit --door <agent|model|workflow|other>; nimbus prove --by-proposer
nimbus briefing [now|list|status]; nimbus memory list|forget; nimbus pre-review <pr-url>
nimbus iac drift|accept-drift; nimbus cost anomalies|waste; nimbus statuspage draft; nimbus oncall now|handoff|pushed
nimbus team schedule <peer> --from --to --duration; nimbus connector writes enable|disable|status ...
```
