# Contributing to Nimbus

Thank you for your interest in contributing. Nimbus is in active development — [`roadmap.md`](./roadmap.md) records what is shipping now. Architecture is stabilising but not all interfaces are frozen.

Before writing any code, read the documents that define what Nimbus is and what we are building this quarter:

- [`architecture.md`](./architecture.md) — subsystem contracts, package dependency rules, and the data flow
- [`roadmap.md`](./roadmap.md) — phase themes, acceptance criteria, and inter-phase dependencies
- The **Non-Negotiables** section below — the principles behind every design decision

---

## Non-Negotiables

These are architectural constraints, not preferences. Contributions that violate them will not be merged, regardless of quality:

| # | Constraint | What it means in practice |
|---|---|---|
| 1 | **Local-first** | No user data or credentials leave the machine without an explicit user action |
| 2 | **HITL is structural** | The consent gate lives in the executor (`executor.ts`), not in a prompt or config. It cannot be bypassed or made optional |
| 3 | **No plaintext credentials** | Vault only — never in logs, config files or environment variables; a secret crosses IPC only on a local connection that completed the gateway's key-file proof (I62), and only to or from the gateway |
| 4 | **MCP as connector standard** | The Engine never calls cloud APIs directly; all external I/O goes through MCP connectors |
| 5 | **Platform equality** | Windows, macOS, and Linux must work identically. All three CI runners must pass |
| 6 | **No `any`** | Use `unknown` for external data; TypeScript strict mode is non-negotiable |
| 7 | **License integrity** | Core package contributions must be AGPL-3.0-compatible; SDK contributions must be MIT-compatible |

---

## Getting Started

### 1. Set Up

```bash
# Requires Bun v1.4+ (CI uses 1.4; tar 8, the extension and registry archive library, needs it). Building the docs site also needs Node >= 22.12.
git clone https://github.com/nimbus-agent/Nimbus.git
cd Nimbus
bun install
```

### 2. Verify Your Environment

```bash
bun run typecheck                    # Must pass with zero errors
bun run lint                         # Biome — format + lint
bun test packages/gateway/src/db     # a quick, scoped test run to prove the toolchain works
```

The whole suite is large and slow; while you work, run the tests for the area you touched. Before pushing, run `bun run preflight:fast` (about 2–3 minutes of static gates).

**Working on the desktop app (`packages/ui`, Tauri).** The desktop app bundles the compiled gateway, the CLI and their sidecars, so `tauri dev`, `tauri build`, `cargo clippy` and `cargo test` in `packages/ui/src-tauri` all fail on a fresh checkout until those are staged into the git-ignored `binaries` folder beside `packages/ui/src-tauri/tauri.conf.json`. Stage them once, and again after a gateway or CLI change you want the app to run:

```bash
bun run desktop:stage -- --dev                                   # builds both binaries + sidecars for this machine (needs Rust; on Windows the MSVC toolset)
bun scripts/desktop/stage-desktop-sidecars.ts --verify           # lists anything still missing
```

If a Tauri command fails with a missing `binaries/…` file, run the `--verify` line: it names each missing file.

On Linux the stager also writes `binaries/linux/`: the `/usr/local/bin` wrappers, the channel markers, the deb and rpm package scripts and `packages.conf.json`, rendered by `scripts/desktop/linux-packaging.ts`. Several embed the version in `tauri.conf.json`, so stage again after a version bump; `--verify` reports each file that no longer matches as stale. A `tauri build` that makes the `.deb`/`.rpm` must pass `--config src-tauri/binaries/linux/packages.conf.json` (run from `packages/ui`), or the `.deb` carries no relations to `nimbus-headless`.

On macOS the stager (and the release workflow, `.github/workflows/release.yml`) re-signs the compiled gateway and CLI ad hoc right after the compile (`codesign --force -s - --identifier dev.nimbus.gateway|dev.nimbus.cli`), so a build can read its own keychain items in a later process. So do the local builds: `bun run build` in `packages/gateway` (`packages/gateway/compile-gateway.ts`) and in `packages/cli` (`scripts/compile-cli.ts`), both through `adhocSignCommand` in `scripts/lib/adhoc-sign.ts`, on macOS only (`scripts/lib/adhoc-sign.test.ts` pins the calls). Without it a source-built gateway is refused its own items on every restart, so the Vault recovery sweep deletes and regenerates its signing keys at each start. A binary you compile another way (a bare `bun build --compile`) needs the same call by hand, one per binary, with its path last:

```shell
codesign --force -s - --identifier dev.nimbus.gateway /path/to/nimbus-gateway
codesign --force -s - --identifier dev.nimbus.cli /path/to/nimbus
```

`bun run build` in `packages/cli` signs whatever a forwarded `--outfile` names. Never add a step between the compile and that re-sign that changes the binary's bytes, and never move the re-sign before a step that does (`scripts/ci/release-macos-adhoc-sign.test.ts` pins the order). Developer ID signing replaces it in a release once the `APPLE_*` secrets are set.

### 3. Find Something to Work On

- Issues tagged [`good first issue`](https://github.com/nimbus-agent/Nimbus/issues?q=is%3Aissue+is%3Aopen+label%3A%22good+first+issue%22) are the best starting point
- Issues tagged [`help wanted`](https://github.com/nimbus-agent/Nimbus/issues?q=is%3Aissue+is%3Aopen+label%3A%22help+wanted%22) are open for contributors
- Connector code lives in [nimbus-agent/nimbus-mcp-servers](https://github.com/nimbus-agent/nimbus-mcp-servers), which has its own issues; the per-connector **sync and indexing** logic stays here
- **Open a discussion before starting any large PR.** Architecture decisions belong in a discussion, not in a surprise diff
- **Ask to be assigned before you start.** Comment on the issue and let a maintainer assign it to you first — it keeps two people from building the same thing. During October and other high-traffic periods, an outside pull request is reviewed only for an issue the author was assigned first, to keep the review queue honest; outside those periods it's the courteous default, not a hard gate — if in doubt, comment on the issue and open the PR anyway.

### October 2026

Nimbus carries the `hacktoberfest` topic and treats October as its main contributor month: the `good first issue` shelf is stocked and every issue on it has an acceptance criterion. Note that **Hacktoberfest 2026 no longer counts pull requests** — the organisers moved to in-person and online events — so there is no PR tally to chase and no `hacktoberfest-accepted` label here. Contribute because the work is useful to you; we will review it on the same terms as any other month.

---

## Development Workflow

### Branch Naming

```text
feat/short-description       # new capability
fix/short-description        # bug fix
refactor/short-description   # internal restructure, no behaviour change
test/short-description       # test-only changes
docs/short-description       # documentation only
```

### Commit message format

Nimbus uses [Conventional Commits](https://www.conventionalcommits.org/en/v1.0.0/) so that `release-please` can derive the next version and generate the `CHANGELOG.md` automatically when a release PR merges.

The format is `<type>(<scope>): <subject>`. Types we use:

| Type | Effect on release-please |
|---|---|
| `feat` | minor bump |
| `fix` | patch bump |
| `perf`, `refactor`, `docs`, `chore`, `test`, `ci`, `build`, `style` | no bump (still appears in the changelog where relevant) |

Append `!` after the type (e.g. `feat!:`) or include a `BREAKING CHANGE:` footer to force a major bump. Use this sparingly — production binaries on the auto-updater channel rely on monotonic semver.

Scope is the package or area touched, e.g. `feat(gateway):`, `fix(cli):`, `docs(roadmap):`. The scope is optional but recommended; release-please groups changelog entries by scope.

Because pull requests are squash-merged, what actually lands on `main` is the **PR title**, not your individual commit messages — so that is where the format matters. The `Validate PR title` check enforces it (scope must be lowercase); you can fix a failing title by editing it on the PR, no new push needed. Individual commit messages inside your branch are not checked.

### Changelog entry

A pull request that changes behaviour, a command or the docs of one adds a file to `docs/changelog.d/`; [its README](./changelog.d/README.md) has the format. Do not edit `docs/CHANGELOG.md`: the release bot moves the entries there after each release.

### Running Tests

```bash
bun test packages/gateway/src/<area>  # the tests for what you changed — the everyday loop
bun run test:integration              # integration tests (real SQLite, real subprocesses)
bun run test:e2e:cli                  # E2E CLI tests (real Gateway + mock MCP servers)
cd packages/ui && bunx vitest run     # UI component tests
bun run preflight:fast                # static gates CI runs — run before every push
bun run preflight                     # the full CI-parity gate set, including the whole test suite
```

Coverage is enforced by two CI gates that read the Linux coverage report: `audit:coverage-floor` (per file, below) and `audit:coverage-scopes` (per directory — for example `engine/` ≥85%, `vault/` ≥90%, most others ≥80%; the list is in `scripts/coverage-floor/check-scopes.ts`). The `test:coverage:*` scripts in `package.json` do **not** enforce anything — Bun ignores their threshold flag — so a green run of one tells you nothing about CI. The full command catalogue and environment-variable overrides live in the [`nimbus-commands`](../.claude/commands/nimbus-commands.md) skill / reference file.

### Cross-platform test conventions

Nimbus runs unit tests on Linux, macOS, and Windows. A test that asserts on a path string can pass on the host where it was written and fail on a different host because Node's default `path` module switches between POSIX and Windows semantics based on `process.platform`. **Never rely on host-default `dirname` / `join` when the test passes a fixed-shape path** — the assertion silently shifts under you on a different runner.

```ts
// ❌ Wrong — host-default `join` produces "C:\\Program Files\\Nimbus\\vec0.dll" on Windows
//    and "C:\\Program Files\\Nimbus/vec0.dll" on Linux. The test passes locally on the
//    author's machine and fails on CI's other-OS runner. (BUG-009 burned us with this.)
import { join } from "node:path";
expect(sidecarPath("C:\\…\\nimbus-gateway.exe", "win32"))
  .toBe(join("C:\\…\\Nimbus", "vec0.dll"));

// ✅ Right — pick the path module explicitly based on the platform the test is asserting against.
import { posix as posixPath, win32 as winPath } from "node:path";
expect(sidecarPath("C:\\…\\nimbus-gateway.exe", "win32"))
  .toBe(winPath.join("C:\\…\\Nimbus", "vec0.dll"));
expect(sidecarPath("/opt/nimbus/bin/nimbus-gateway", "linux"))
  .toBe(posixPath.join("/opt/nimbus/bin", "vec0.so"));
```

The same rule applies to production helpers that accept a `platform` argument and run on a host where `process.platform` differs — branch on the argument, not on `process.platform`.

The `pr-quality-cross-platform` job (`.github/workflows/ci.yml`) runs the same whole-repo test paths on macOS and Windows at PR time as the push matrix — `packages/gateway packages/cli packages/registry-format scripts` with `--parallel`, so unit, integration and e2e alike, each file isolated in its own worker — and this class of regression is therefore caught before merge rather than on `main`. Only the number of shards differs: a pull request cuts both systems in two, `main` cuts only Windows. Both run through `scripts/ci/test-with-retry.ts`, which retries once and re-runs only the failed files when it can attribute every failure, and kills an attempt that has printed nothing for 5 minutes as hung; coverage and packaging stay Ubuntu-only.

Those macOS and Windows legs retry a failed suite once, so a test that fails and then passes leaves the leg green with only a warning annotation behind. The nightly [`flaky-tests.yml`](../.github/workflows/flaky-tests.yml) workflow gathers those annotations into one `Flaky tests on CI` issue (label `flaky-tests`), worst first: fix what it lists rather than leaning on the retry. `bun scripts/ci/flaky-tests-report.ts --days 3` prints the same report locally and writes nothing.

### Using the `nimbus-*` skill set (Claude Code / compatible AI assistants)

The repository ships a set of `nimbus-*` skills under `.claude/commands/` that codify how to do common contributor tasks correctly. The ones most contributors reach for:

- **Architecture & navigation:** `nimbus-architecture` (subsystem overview), `nimbus-file-map` (where things live), `nimbus-commands` (the full `bun run` + CLI catalogue with coverage gates and env-var overrides).
- **Before you push:** `nimbus-preflight` (which gates to run and why local green is not CI green), `nimbus-testing` (which test layer for which subsystem).
- **Security invariants:** `nimbus-security-invariants` (the triple rule — wiring + docs + test), `nimbus-tool-output-envelope` (I11), `nimbus-tauri-allowlist` (I7), `nimbus-http-write-surface` (I13).
- **Subsystem authoring:** `nimbus-ipc` (JSON-RPC method conventions), `nimbus-connector-authoring` (first-party MCP connectors), `nimbus-agent-patterns` (built-in agents), `nimbus-db-migrations` (SQLite schema), `nimbus-embedding-routing` and `nimbus-index-body-depth` (how an indexed item type is embedded and how much of its body is stored).

The full list, with a one-line "use when" for each, is the Skill References table in `CLAUDE.md`.

When working in Claude Code (or a compatible AI assistant that respects skills), they load automatically and prevent the most common cross-cutting mistakes — orphan security defenses, broken HITL invariants, dead-code allowlist entries, and the like.

Direct browsing: see `.claude/commands/` and the index in `CLAUDE.md`. The skills are equally useful as plain reading material if you are not using an AI assistant.

### Shell scripts and audit gates

The `scripts/` directory holds repository tooling — release packaging (`scripts/release/`, `scripts/install/`, `scripts/linux/`, `scripts/windows/`), structural audits (`scripts/structure-audit/` — invariant checks, OpenAPI drift, doc-ref drift, license check), CI helpers (`scripts/ci/`), per-package coverage-floor (`scripts/coverage-floor/`), README generators (`scripts/audit/`), and the asciinema hero-cast harness (`scripts/cast-driver/`). Most `.ts` scripts have a sibling `.test.ts` (not every one does); the suite is wired as `bun run test:scripts` and runs in CI. The full list of contributor-facing `bun run` scripts (and the env-var overrides that gate them) lives in the [`nimbus-commands`](../.claude/commands/nimbus-commands.md) skill / reference file.

### Before Opening a PR

- [ ] `bun run typecheck` passes with zero errors
- [ ] `bun run lint` passes (or `bun run lint:fix` was run)
- [ ] All existing tests pass
- [ ] New behaviour is covered by tests
- [ ] New or changed source files clear the per-file coverage floor (below)
- [ ] You have not introduced any `any` types
- [ ] Platform-specific code is behind the `PlatformServices` abstraction
- [ ] No credentials, tokens, or secret values appear in any log, IPC message, or config

### The per-file coverage floor

`audit:coverage-floor` enforces **≥85% line and ≥80% branch coverage on every non-exempt file**, including new ones. A new connector or script will be rejected by it unless its tests carry it over both floors.

It is **CI-Linux-authoritative** — running it on Windows or macOS produces false violations, so do not trust a local pass or panic at a local failure. Reproduce what CI sees with:

```bash
bun run verify:docker --full
```

If a file is genuinely untestable glue rather than logic, it can be excluded — but excluding is a reviewed decision, not a default. Say why in the PR description.

---

## Adding a New MCP Connector

Connectors live in their own repository, [nimbus-agent/nimbus-mcp-servers](https://github.com/nimbus-agent/nimbus-mcp-servers), and ship as
the `@nimbus-dev/connectors` npm package that this gateway consumes. Add or change one there, by
hand, following that repository's
[guide to adding a connector](https://github.com/nimbus-agent/nimbus-mcp-servers/blob/main/docs/adding-a-connector.md):
the `connectors/<id>/` layout, the manifest, the tool surface, credentials and the gates.

A connector that the gateway should also INDEX needs its sync handler and registry entry here, in
this repository — adding one touches both repos.

**[`create-nimbus-connector`](https://github.com/nimbus-agent/create-nimbus-connector) 0.14.0
and later generates a connector for that repository.** Run it from inside a nimbus-mcp-servers
checkout. It writes `connectors/<id>/` in that repository's layout: a `src/server.ts` bootstrap, the
tool surface in `src/tools.ts`, `../../../shared/*` imports and a TypeScript config extending
`../../tsconfig.base.json`. It also adds the root `exports` entry, then prints the remaining edits
(the connector count, the launcher eligibility counts and any `WRITES` entry) as exact text to
apply. A spec with write tools declares their write safety (`writeScope.kinds`, and `mutates`,
`recoverable` and `scopeTarget` on each write tool, plus `preState` when the write is not
recoverable), and they register through the
consent kit. Its release gate generates every fixture into a copy of that repository and runs the
repository's own `bun run check`.

Its `--standalone` output does not depend on that layout. It is for a connector that lives outside
the connectors repository: a self-contained package that resolves its helpers from the published
`@nimbus-dev/sdk` instead of relative paths. Model its spec on one of the generator's own fixtures;
`fixtures/netlify.spec.json` is a good read-only example.

```bash
bunx create-nimbus-connector --spec ./your-service.spec.json --standalone
```

**`nimbus scaffold mcp` is not the tool for a first-party connector either.** It emits a standalone
user MCP server (its sibling `nimbus scaffold extension` scaffolds a publishable extension) with no connector manifest, and every connector gate —
`audit:connector-registry-drift` here, `audit:connector-entrypoints` and `audit:connector-deps` in
the connectors repository — keys off that file, so its output is invisible to all three. They report
clean, which is not the same as done.

### After writing it

Everything else about the connector package happens in the connectors repository and is described
there, in the guide linked above and in its contributing guide. Its single pre-push command is
`bun run check` (lint, typecheck, the connector audits and the full suite).

This repository picks the connector up only after it is **published** in a new
`@nimbus-dev/connectors` release: the maintainer bumps the pin here and regenerates the bundled
registry (`bun run gen:connector-registry`, checked by `audit:connector-registry-drift`). You do not
need to do that in your connector PR. Gateway-side indexing for the new connector — a sync handler —
is a separate PR here, and can follow once the connector is published.

Run the SDK contract tests against your manifest with `runContractTests(manifest)` from
`@nimbus-dev/sdk` — it validates the mandatory tool surface, the HITL declaration, the item-ID
format and the `SyncResult` shape. If your connector declares `permissions.{network,filesystem}`
for the sandbox, also run `runSandboxContractTests()`. `MockGateway` from `@nimbus-dev/sdk/testing`
stubs IPC in unit tests.

See the [architecture](./architecture.md) for connector mesh details.

---

## Contributing a Docs Page

The documentation site ([nimbus-agent.dev](https://nimbus-agent.dev)) is an Astro Starlight project in
`packages/docs`, and a missing connector page is one of the best first contributions: it needs no
credentials and no gateway code.

- **Where:** `packages/docs/src/content/docs/connectors/<service>.mdx`, with underscores in the
  service id written as hyphens (`google_drive` → `google-drive.mdx`). The sidebar picks the file up
  automatically — no config edit.
- **Shape:** copy the section structure of an existing page such as `linear.mdx` or `aws.mdx`.
- **Source of truth:** the connector's own directory in
  [nimbus-mcp-servers](https://github.com/nimbus-agent/nimbus-mcp-servers/tree/main/connectors) —
  its `README.md`, `nimbus.extension.json`, and the tool registrations in `src/tools.ts` (or
  `src/server.ts` where there is no `tools.ts`).
- **Authentication:** do not copy the command from another page, and check the connector's README
  rather than trusting it — several still show a command that fails. There are three cases:
  - **OAuth connectors** (Zoom, Figma, Salesforce, …) use `nimbus connector auth <service>`.
  - **Token connectors with a dedicated flow** also use `nimbus connector auth <service>`, with the
    flags that service takes (for example `--token`). The services with such a flow are the keys of
    `PAT_CONNECTOR_AUTH_HANDLERS` in `packages/gateway/src/ipc/connector-rpc-handlers/auth.ts`
    (GitHub, GitLab, Linear, Jira, Confluence, AWS, Datadog, Sentry and others).
  - **Every other connector** is configured with `nimbus vault set <service>.<key>`, which prompts for the value;
    `connector auth` fails for these. The keys are listed per service in `CONNECTOR_VAULT_SECRET_KEYS`
    (`packages/gateway/src/connectors/connector-secrets-manifest.ts`).

  The `good first issue` for each page says which case applies and names the keys.

Build and check it locally — this is the same command the `Docs checks` CI job runs, and it type-checks
the site and validates every internal link:

```bash
bun run docs:build                   # astro check + astro build (needs Node >= 22.12 on PATH)
bun run --filter @nimbus/docs dev    # live preview while you write
```

---

## Adding a New Dependency

Before adding any package with `bun add`, run:

```bash
bun run check-package <name>
```

Verify the printed author, maintainer, created date, and version count look reasonable. The script warns on packages less than 7 days old — these are a common slopsquatting / typosquatting vector and should not be added without an explicit reason.

---

## Updating Dependencies

Nothing updates dependencies automatically. Dependabot version updates were retired on 2026-10-02. Each of its grouped PRs needed a full CI cycle, and clearing its last weekly batch (#1573–#1576) took two days and a dozen hand-pushed fixes, none of them for a real incompatibility. Dependencies now move in a **periodic manual bulk update**: one PR that takes every workspace and every ecosystem forward at once.

Dependabot **alerts** stay on, so a vulnerable dependency still appears under the repository's **Security** tab, and the required `Dependency audit` check still fails a pull request on a live npm advisory. `Cargo audit (Tauri)` and `Cargo deny` do the same for Rust, on every pull request that touches it, on every push to `main` or `develop`, and in the nightly run. When a newly published advisory turns `main` red, a `Security gate is red on main` issue opens on its own. The fix is usually a root `overrides` bump; `scripts/structure-audit/accepted-advisories.ts` records the order of preference.

### The procedure

1. **Find what is behind.** `bun outdated --filter="*"` reports the direct dependencies of every workspace against their `latest` release. It says nothing about a transitive package that only a root `overrides` pin holds, which is most of them, so check each entry in the `overrides` block of `package.json` against its latest release separately.
2. **Read before you take a major.** That includes a 0.x minor (`0.9` → `0.10`), which semver treats as breaking and which a `^0.9` range will not pick up anyway. Land each major as its own commit within the pass, so it can be reverted alone.
3. **Edit the range by hand in every workspace manifest that declares the package**, then run `bun install`. `git grep -n '"<pkg>"' -- '*package.json'` finds every declaration. Never run `bun update <pkg>` at the repository root: in a workspace repo it adds `<pkg>` to the **root** `package.json` as a new direct dependency instead of bumping the workspace that declares it. Bumping one workspace and not another leaves two copies installed. Two copies of a peer dependency surface as a type error at your own call site that names neither copy; `ls node_modules/.bun | grep '^<pkg>@'` lists every installed copy, one entry per version (a scoped package is spelled `@scope+name` there, e.g. `@types+react@`).
4. **Keep root `overrides` consistent with the ranges.** An override outranks every declared range, so moving a declaration past its pin changes nothing that is installed: move the pin in the same change. `audit:override-drift` fails on a pin that contradicts a declared range, and on a pin for a directly declared package that nothing in `bun.lock` depends on transitively, since such a pin lifts nothing. After any change to `overrides`, run `bun install --force`. That includes a rebase onto a `main` whose overrides moved. A plain `bun install` against a lockfile that already satisfies every range does not apply a changed override, and still reports "no changes".
5. **Rust:** run `cargo update` in `packages/ui/src-tauri` to refresh `Cargo.lock` within the ranges `packages/ui/src-tauri/Cargo.toml` allows; edit `Cargo.toml` itself for a deliberate minor or major move. Two advisory ignore lists move with it: `packages/ui/src-tauri/deny.toml` ignores every accepted advisory, including the unmaintained and unsound ones, while the `cargo audit --ignore` flags in `.github/workflows/security.yml` carry only the accepted vulnerabilities (today one, for `zbus`), because `cargo audit` only warns on the other kinds. Re-check both whenever Tauri moves, and drop an ignore from both once the advisory no longer applies.
6. **GitHub Actions:** every third-party `uses:` is pinned to a full 40-character commit SHA, which `audit:action-sha-pins` enforces, with the tag kept as a trailing comment (`uses: <owner>/<action>@<sha> # vX.Y.Z`). To move a pin, resolve the release **tag** to its **commit**: `gh api repos/<owner>/<repo>/commits/<tag> --jq .sha` peels an annotated tag, where reading the tag ref returns the SHA of the tag object instead. Replace the pin in every workflow under `.github/workflows` and every composite action under `.github/actions` that uses that action.
7. **First-party packages** follow the same steps. `@nimbus-dev/connectors` publishes from its own repository without touching the gateway, so nothing fails when it is ahead of the pin; `bun run report:connector-version-skew` says what is published but not pinned. Moving the pin is a gateway PR, and that PR is gated: the frozen lockfile, regenerating the bundled registry (`bun run gen:connector-registry`, checked by `audit:connector-registry-drift`), the connector-writes manifest sync and row tests, and the compiled binary's connector boot.
8. **Verify the whole pass.** Run `bun run preflight`, which is the full CI-parity set. Then run `bun audit` and `bun run audit:advisories`, which only CI runs (they need the npm registry). Add `cd packages/ui && bunx vitest run` when a UI dependency moved, and `bun run docs:build` when anything in `packages/docs` moved (it needs Node >= 22.12). CI runs `cargo audit` and `cargo deny` on every PR that touches `packages/ui/src-tauri`.

Title the PR `chore(deps): …`, or `fix(deps): …` when the pass clears an advisory that users should receive in the next release.

### Packages that move together

- **`react`, `react-dom`, `@types/react` and `@types/react-dom`**, in every workspace that declares them (`packages/ui`; `react` and `@types/react` in `packages/cli` too). React refuses to boot when `react` and `react-dom` differ; a `react-dom`-only bump once failed 47 of 74 UI test files.
- **`@tauri-apps/*` and the Rust `tauri` crates.** Move `packages/ui/package.json`'s `@tauri-apps/*` in the same pass as `tauri`, `tauri-build` and `tauri-plugin-*` in `packages/ui/src-tauri/Cargo.toml`. The Tauri CLI compares `@tauri-apps/api` with the `tauri` crate, and each `@tauri-apps/plugin-<name>` with its `tauri-plugin-<name>` crate, and stops with "Found version mismatched Tauri packages" when a pair's major.minor differ.
- **`vitest` and every `@vitest/*` package.** `@vitest/coverage-v8` declares the exact `vitest` version as its peer.
- **The `github/codeql-action` sub-actions.** `init`, `autobuild` and `analyze` (`.github/workflows/codeql.yml`) and `upload-sarif` (`.github/workflows/security.yml`, `.github/workflows/scorecard.yml`) are one action at one version, so pin all of them to the same SHA.
- **`@biomejs/biome` and the `$schema` URL in `biome.json`.** Set the URL to the version that actually installed (`node_modules/@biomejs/biome/package.json`), not the range you typed. A mismatch is reported only as an info diagnostic, so `bun run lint` stays green while editors validate the config against a stale schema.
- **`sharp` and its libvips license pins.** A `sharp` bump usually moves its prebuilt `@img/sharp-libvips-*` binaries, whose LGPL exception in `scripts/structure-audit/check-js-licenses.ts` is pinned to exact versions on purpose. Move those pins and the matching line in `docs/license-policy.md` together. The pins cover the ten macOS and Linux packages in `bun.lock`; Windows bundles libvips inside its sharp platform package. Run `bun test scripts/structure-audit/check-js-licenses.test.ts` to check the locked packages on any host, and confirm `audit:js-licenses` on macOS and Linux (for Linux, use `bun run verify:docker` or CI if needed).

### Majors that are held back

The bulk update of 2026-10-03 (#1597) cleared two of the three earlier blockers. `vite` 8 and
`@vitejs/plugin-react` 6 landed together. js-yaml 5 landed with named imports, plus `USER_YAML_SCHEMA`
to restore the merge keys and tags it dropped. The majors below are still held back. Each entry records
why at the time it was written, not a standing fact. Blockers clear without notice, so **re-test each one
before assuming it still holds**, take the major in the pass where it clears, and delete its entry in
that same pass.

- **TypeScript 7 in `packages/docs`.** The rest of the repository is on TypeScript 7. Re-tested on
  2026-11-24 with 7.0.2: `astro check` (the docs typecheck and build step) still stops with "astro check
  does not currently support TypeScript 7.0", and `@astrojs/check` 0.9.12 still declares
  `typescript: ^5.0.0 || ^6.0.0`. Astro's TypeScript 7 route is the experimental
  `@astrojs/ts-content-mapper`, which needs TypeScript 7.1+. The root `typescript-compiler-api` alias also
  stays on 6, for two reasons, both re-tested on the same date. First, TypeScript 7 still exports its
  compiler API only under explicitly unstable subpaths (`typescript/unstable/*` in 7.0.2), and
  `scripts/cleanup/strip-comments.ts` and `scripts/cleanup/survey-oc.ts` drive it directly. Second,
  `audit:boundaries` hands the alias to dependency-cruiser through
  `scripts/structure-audit/dependency-cruiser-ts6-preload.ts`. dependency-cruiser 18.9.0 (its latest
  release) accepts `typescript` `>=2.0.0 <7.0.0 || >=7.1.0 <8.0.0` and reports "typescript@7.0 is not
  supported as its API lacks what dependency-cruiser needs", so with the alias on 7.0.2 the gate cruised
  nothing and failed loudly. It cannot rely on whichever `typescript` bun links where dependency-cruiser
  looks: that link flips between 6 and 7 from one install to the next. To re-check: whether TypeScript 7.1
  is stable, then `@astrojs/check`'s peer range and `bun run typecheck` with the docs workspace on 7, and
  `bun run audit:boundaries` with the alias on 7.1+.
- **msw 3** (gateway devDependency). msw 3 intercepts requests by patching `node:net`/`tls` sockets, and
  Bun's native `fetch` never goes through them. Re-tested on 2026-11-24 with msw 3.0.7 on Bun 1.4.5 (with
  `onUnhandledRequest` renamed to `onUnhandledFrame`, which msw 3 requires and silently ignores under the
  old name): all 15 tests in `msw-handlers.test.ts` failed, because the requests reached the real Google
  and GitHub APIs (a probe handler for `https://www.googleapis.com/probe-x` was never hit, and an
  unhandled request returned Google's own 404 instead of an error). To re-check: run the same file, and
  a probe like that one, on the new version.
- **WiX 6 and 7** (the release MSI). Their binaries are released under the Open Source Maintenance Fee
  EULA, so adopting them is a licensing decision for the maintainer, not a version bump.

Toolchains are not part of a bulk update and move in their own PRs. That covers the Rust pin in
`rust-toolchain.toml` and Bun in CI (`setup-nimbus-ci`'s `bun-version` default).

---

## Package Dependency Rules

```text
gateway    ← must not import from cli or ui
cli        ← IPC-only communication with gateway (no source imports)
ui         ← IPC-only communication with gateway (no source imports)
sdk        ← must not import from gateway, cli, or ui
@nimbus-dev/connectors  ← the connectors, consumed from npm (own repo)
```

Circular dependencies are forbidden. The linter will catch cross-package source imports.

---

## Pull Request Process

1. Open an issue or discussion first for anything non-trivial
2. Fill in the pull request template completely — incomplete PRs will be returned
3. Sign the CLA if this is your first PR (see [below](#contributor-license-agreement-cla)); the `cla` check stays red until you do
4. All required CI checks must be green before merge. To run the optional desktop build check on a PR, add the `ci:e2e-desktop` label (that retriggers CI so the E2E job can run). After merge, the 3-OS desktop build check runs on `main` when the push changed `packages/ui/`, and nightly either way.
5. The maintainer reviews and merges. Pull requests are **squash-merged** — the only merge method enabled — so the PR title becomes the commit subject on `main`: write it in the Conventional Commits format above.

**CI on your first pull request waits for a maintainer.** GitHub does not run workflows on a pull request from a first-time contributor's fork until a maintainer approves the run, and that approval is needed again for each push until your first PR merges. If your PR shows checks as "waiting for approval", that is on us, not you — it counts toward the 72-hour first response below, and a nudge is welcome.

### What to expect from the maintainer

**First response within 72 hours** on any new issue or pull request — a review, a question, or at minimum an acknowledgement that it is queued. Nimbus is maintained by one person, so a full review may take longer than the first response; if 72 hours pass with silence, a nudge on the thread is welcome and appropriate.

### Becoming a maintainer

**Write access is offered after three merged, non-trivial pull requests** — a change that needed review, not a typo fix or a one-line bump. The switches that move this repository from single-maintainer to two-maintainer mode (required approvals, code-owner review, last-push approval, bypass mode) are already written down in `.github/rulesets/general-branch.json` under `$contributor_two`, so granting it is one reviewed diff rather than a negotiation.

---

## Reporting Bugs

Use the **Bug Report** issue template. Include:

- OS and version
- Bun version (`bun --version`)
- Exact command run and full output
- Whether it is platform-specific (does it reproduce on another OS?)

For security vulnerabilities, **do not open a public issue** — see [`SECURITY.md`](./SECURITY.md).

---

## Contributor License Agreement (CLA)

Before your first pull request to a Nimbus public repo can merge, you must sign
the CLA — a one-time, sign-by-comment step enforced by a required `CLA Assistant`
check. The bot will prompt you; reply with exactly:

```text
I have read the CLA Document and I hereby sign the CLA
```

The check also needs every commit to carry an e-mail address of a GitHub account that
has signed, and the account that opens the pull request to have signed too.

One signature covers all Nimbus public repos. See the
[Individual CLA](https://github.com/nimbus-agent/.github/blob/main/CLA/ICLA.md);
contributing for an employer uses the
[Corporate CLA](https://github.com/nimbus-agent/.github/blob/main/CLA/CCLA.md).

**Why a CLA.** It grants a broad, relicensable license so the AGPL-3.0 core can
be offered under more than one license in future — something a DCO cannot do.

**MIT → AGPL is one-way.** The gateway/CLI/connectors are AGPL-3.0; `@nimbus-dev/sdk`
and `@nimbus-dev/client` are MIT. Code may flow **MIT → AGPL** but never the
reverse: a patch to the MIT packages must not be derived from AGPL-licensed parts
of this repository. If unsure which side your change sits on, ask in the PR.

---

## Questions

Open a [GitHub Discussion](https://github.com/nimbus-agent/Nimbus/discussions) rather than an issue. Issues are for confirmed bugs and accepted feature requests.
