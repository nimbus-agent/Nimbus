---
name: nimbus-preflight
description: >
  How to run the local CI-parity pre-flight before pushing a Nimbus PR, why
  `test:ci` is not enough, and the workflow guardrails. Use this skill when the
  user asks "what should I run before pushing", "why did my PR fail CI", "how do
  I avoid CI failures", "pre-flight" / "preflight", "which gates does CI run",
  when wiring a new CI gate (it must be added to the manifest or the drift test
  fails), or when touching cross-platform path code / git hooks / SonarQube CI.
---

# Nimbus Pre-flight & Workflow Guardrails

## Run this before pushing

- `bun run preflight` — **full** local CI parity: every gate CI runs (typecheck, Biome, markdownlint, all `audit:*`, duplication, cross-platform, build, `test:ci`, coverage floor). Fail-fast; `--no-bail` runs them all; `--list` prints the gate list.
- `bun run preflight:fast` — the cheap static gates only (~2-3 min). Catches the majority of PR failures without the full test run.

**`bun run test:ci` runs only the test suite — it is NOT the full gate set.** `preflight` is. The historical habit of running just `test:ci` is the #1 cause of PRs that fail on gates the author never ran locally.

## Merging — the gate only protects `main` if you wait for it

**Ten checks gate the merge, and one of them is an aggregator.** `PR quality — required gates` is an
`if: always()` job that `needs:` every other `ci.yml` PR job, so adding, renaming or matrix-ing a gate
inside that workflow never needs a ruleset edit. The other nine (six Security contexts, two CodeQL
`Analyze (…)`, `cla`) are named in the ruleset individually — re-derive the list with
`gh api repos/nimbus-agent/Nimbus/rulesets/14784377` rather than trusting prose.

**No merge queue, and no up-to-date rule.** A PR can merge the moment its ten required checks are
green, and `gh pr merge <n> --squash --auto` merges it then with nobody watching. The merge queue
that ran from 2026-09-30 to 2026-10-02 was retired: every entry re-ran the whole gate, 21–52 minutes,
after its PR was already green. No workflow listens for `merge_group` any more. What that gives up:
a PR's checks test it merged into `main` as `main` stood when they ran, so two PRs that are each
green can still break `main` together. When `main` goes red right after two merges that both passed,
suspect that interaction before a flake. Re-enabling a queue is not a ruleset-only change: every
required context must then report on `merge_group` too, or every merge stalls waiting for one that
never comes (#1583 wired that into four workflows, and the queue's retirement took it out again).

**No Dependabot.** Version-update PRs were retired on 2026-10-02; security alerts stay on.
Dependencies move in periodic manual bulk updates, and `docs/CONTRIBUTING.md` § Updating
Dependencies has the procedure, the packages that must move together and the majors that were
previously held back (a record to re-test on each pass, not a standing blocker list). When
a newly published advisory turns `main` red overnight, a "Security gate is red on main" issue opens;
the fix is usually a root `overrides` bump, checked by `audit:override-drift`.

**The bypass is silent.** The _General_ ruleset (14784377) lists those checks as required, and its
sole bypass actor is `OrganizationAdmin` with `bypass_mode: "always"`. For a repo admin the merge button stays enabled while checks are pending,
and using it produces **no bypass annotation anywhere on the PR**. Nothing in the UI distinguishes
"merged green" from "merged before the gate reported".

- Wait for `PR quality — required gates` to report, or delegate the waiting:
  `gh pr merge <n> --squash --auto`.
- `bun run verify:pr` exists for exactly this and refuses to call a still-pending PR green.
- **Triage rule:** when `main` goes red, compare the merge timestamp to the required check's
  `started_at` *before* reaching for a flake explanation:

  ```bash
  gh pr view <n> --json mergedAt,mergedBy
  gh api repos/nimbus-agent/Nimbus/commits/<sha>/check-runs \
    --jq '.check_runs[]|select(.name=="PR quality — required gates")|{status,conclusion,started_at,completed_at}'
  ```

  A merge-before-green is indistinguishable from a post-merge regression until you look at the
  clock. Precedent: #1298 merged at 17:47:15Z; its required gate started at 17:57:44Z and failed.

## When your local green still doesn't match CI

- `bun run verify:docker` — runs the manifest's **fast**-tier gates inside `oven/bun:1.4` (the CI bun) at `/src`, a normal path. Reach for it when a gate is green locally for a reason that isn't correctness: a path exclusion (a worktree under `.claude/` excluded itself from Biome) or an OS difference. `--full` adds build + `test:ci` + coverage floor; `--rebuild` refreshes the cached image after a `BASE_IMAGE`/apt change.
- `bun run verify:docker --changed` — runs **only the tests your branch touched** in the CI Linux image: the changed `.test.ts` files, plus the colocated `.test.ts` sibling of every changed source file. This is the answer to the largest *real* PR-failure category — "Unit tests (with coverage) — Linux" was 6 of the 15 identified step failures in the 2026-08-21 sample, and it does not reproduce on a Windows or macOS box at all, so the only way to see one was to push and wait ~12 minutes. Typically seconds once the image is cached. **It is not a substitute for `--full`:** `mock.module` contamination is a CROSS-FILE effect that appears only in the combined `bun test packages/cli/src` run, so a narrow run cannot reproduce it — a green `--changed` is evidence about your files, never about the suite. With no changed test file and no colocated sibling it exits 0 and says so rather than degrading into a whole-suite run.
- `bun run verify:pr` — reads the PR's real check state via `gh` and refuses to call a **conflicted or still-pending** PR green. A merge-conflicting PR runs no `pull_request` workflows at all and looks passing. It also fails when the merge-gating check is **absent** from the list entirely — the #1298 shape, where reported checks were green because the aggregator had not been created yet.
- `bun run typecheck:tests` — typechecks `packages/{gateway,ui}/test/**`, which no package's tsconfig `include` covers, so plain `typecheck` is blind to them (#1038). Ratchets against `docs/structure-audit/typecheck-tests-baseline.json`: only NEW errors fail. Part of `preflight:fast`; also runs in the ubuntu PR gate.
- `bun run audit:platform-test-gaps` — **advisory, runs inside `preflight:fast`.** Names the tests in your diff that will not execute on your OS. `it.skipIf(process.platform === "win32")` never runs on a Windows dev box: `bun test` and `preflight` both report green having skipped it, so CI is its first execution and a red macOS leg is your first feedback. Measured on this repo: `platform/sandbox/win32.test.ts` has tests that cannot run on Windows — including the one that reached `main` red on 2026-08-21. It exits 0 always (platform-gated tests are correct; not knowing about them is the defect), and under-reports by design — it decides only literal `process.platform` / `platform()` comparisons and stays silent on composite conditions, so "nothing reported" is never proof of full coverage. When it names POSIX-only sites, `bun run verify:docker` executes them; macOS-only sites have no local equivalent.
- `bun run typecheck:tests:update-baseline` — rewrite that baseline. Run it when you legitimately add debt, and when you **pay debt down** (the ratchet fails on an improvement so the slack gets banked rather than left as future allowance). Review the diff; it must never grow silently.

## The gate manifest (single source of truth)

`scripts/lib/preflight-gates.ts` — `PREFLIGHT_GATES` (each `{ name, cmd, tier }`) + `CI_ONLY_GATES` (gates CI runs that preflight intentionally skips: publish, packaging, external services, perf benches).

**Adding a new CI gate?** Add its `bun run`/`bunx` invocation to `PREFLIGHT_GATES` (right tier) — or, if it's genuinely CI-only, to `CI_ONLY_GATES`. The drift test `scripts/preflight.test.ts` parses every workflow's `run:` blocks and **fails** if a `bun run`/`bunx` gate is in neither list. This is what keeps local == CI.

## Cross-platform discipline

Develop on one OS, but CI runs all three — and **PRs now gate on macOS + Windows too**, not just
Ubuntu: `pr-quality-cross-platform` runs one leg on `macos-15` and one on `windows-2025`, each
executing the SAME whole-repo command as the push matrix
(`bun test packages/gateway packages/cli packages/registry-format scripts --parallel`, each file isolated in a worker).
Treat "it passes on Ubuntu" as covering roughly half the gate. Note what that equality buys and
what it does not: the legs load the same FILES in the same process SHAPE as the push run, which is
what makes a green PR leg predictive at all — but they still run on runners ~13–18× slower than a dev machine,
so a wall-clock assumption that holds locally can still fail there. Build paths with `path.join()` / `os.tmpdir()` / `PlatformServices`, never hardcoded separators. `bun run audit:cross-platform` flags hardcoded **Windows-separator** path literals (backslash, drive-letter `C:\`, UNC `\\server`) in `*.test.ts(x)` assertions — the "passes on my Windows machine, fails on the Ubuntu PR gate" footgun. POSIX forward-slash absolutes (`/tmp/...`, `/home/...`) are intentionally **not** flagged: in this codebase they are overwhelmingly legitimate data values (socket-path fixtures, env-var pass-throughs, HTTP/API routes) that a regex cannot distinguish from a constructed path — an empirical pass produced 52 false positives and 0 real bugs, so reliable POSIX-absolute detection is deferred to the AST v2 rewrite (see the script header). The same audit refuses `maxRetries` in production code under a package's `src`: Bun ignores it in `rmSync` and `fs/promises` `rm`, so use `rmDirWithRetry` (gateway `util/`, CLI `lib/`). Genuinely platform-specific literal, or an unrelated `maxRetries`? End the line with `// cross-platform-ok`.

**A retry can hide a flake.** Both macOS/Windows legs retry once (only the failed files when the
JUnit attributes every failure, the whole command otherwise), and a retry that
passes leaves a green leg with only a warning annotation behind. The nightly
`.github/workflows/flaky-tests.yml` keeps one `Flaky tests on CI` issue listing those tests, worst
first; `bun scripts/ci/flaky-tests-report.ts --days 3` prints the same report locally without
writing anything.

`bun run audit:windows-console` covers the opposite direction — a Windows-only defect no Linux
gate and no test can see. The Gateway is launched detached and console-less (`spawn-gateway.ts`
passes `windowsHide: true`), so on Windows every console-subsystem child it spawns is handed a
brand-new console **and a visible window**: measured 8 visible windows for 8 children, 0 with
`windowsHide: true`. The user-visible symptom is console windows flashing on an idle machine —
one per `git blame`, and `filesystem-v2-sync` spawns up to 300 in one sync.
So every spawn under `packages/gateway/src` must pass `windowsHide`, route through
`platform/spawn-capture.ts`, or carry `// windows-console-ok: <reason>`. `packages/cli` is out of
scope: it is a console app whose children inherit the user's terminal. **Do not try to verify this
by counting `conhost.exe`** — `CREATE_NO_WINDOW` still allocates a console and still spawns a
conhost, it is only invisible, so both modes give identical conhost counts; enumerate visible
`ConsoleWindowClass` windows instead.

## Git guardrails (opt-in)

`bun run hooks:install` points `core.hooksPath` at `.githooks/` (warns + needs `--force` if you already use another hooks path):

- **pre-commit** refuses commits on `main`/`develop` — branch first. Override: `NIMBUS_ALLOW_DEFAULT_BRANCH_COMMIT=1`.
- **pre-push** runs `preflight:fast`. Override (emergency/trivial): `NIMBUS_SKIP_PREPUSH=1`.

## SonarQube — the quality gate IS blocking

Two distinct steps in `_test-suite.yml`, do not conflate them:

- **"SonarQube Cloud analysis"** (the `sonar-scanner` upload) is `continue-on-error: true`, but a scan that uploads nothing (an out-of-memory crash, exit 3, a network failure) now FAILS the gate step below (no `report-task.txt` is fail-closed); a transient one is a rerun.
- **"SonarQube quality gate (enforced)"** polls the `project_status` API and **`exit 1`s when the gate verdict is `ERROR`** — this **blocks the PR / push check**. New-code coverage, new smells/bugs/vulns, and unreviewed security hotspots can all flip the gate to ERROR.

There is no local equivalent packaged (it needs `SONAR_TOKEN` + server-side analysis). If a PR's SonarCloud check is red, use the **`nimbus-sonar-gate`** agent — it queries the gate + issues + hotspots via the API and applies fix-not-exclude fixes.

## Gates you CANNOT reproduce on one dev box

These only run in CI (other OS, external tooling, or network) — when one reds, don't guess, drive it down with the named agent:

- **Coverage floor** is **Linux-authoritative**: local lcov on Windows/macOS diverges from CI by tens of percent on OS-specific files. Reproduce with `bun run verify:docker --full` or `scripts/coverage-floor/reseed-docker.sh`, both pinned to `oven/bun:1.4` like CI. (The script used `oven/bun:latest` until 2026-10-03, and pinned `1.3` until CI moved to Bun 1.4 in #1651; keep the pin on CI's minor, never `latest`.) Red gate → **`nimbus-coverage-floor`** agent.
- **SonarCloud quality gate** (above) → **`nimbus-sonar-gate`** agent.
- **Cross-platform Windows/macOS** unit legs, **CodeQL / Trivy / cargo-audit / cargo-deny** and **install-smoke (3-OS)** cannot be reproduced on one dev box, but every one of them runs on the PR, not only after merge. The cross-platform legs block through `PR quality — required gates`; CodeQL, Trivy, cargo-audit and cargo-deny are required contexts of their own; install-smoke runs on PRs that touch the installers or gateway/CLI source and is not required. A red one → **`nimbus-ci-doctor`** agent. (The client's real-Node ESM node-compat job left this repository with `@nimbus-dev/client` in #758; its test lives in [nimbus-agent/nimbus-client](https://github.com/nimbus-agent/nimbus-client) now.)

## Static gates worth knowing

- **`audit:status-drift`** — keeps the doc "status surfaces" (CLAUDE.md, GEMINI.md, architecture.md, SECURITY-INVARIANTS.md) in sync with the canonical highest invariant (`I<N>`) and schema version (`V<N>`) read from code. Bumping an invariant/migration without updating the status lines fails this gate. It also derives three claims the docs make about code: the I13 write-route surface (count + full enumeration, now across `cli/gateway.md`, `SECURITY-INVARIANTS.md` and the `nimbus-http-write-surface` / `nimbus-federation-identity` skills), the I7 `allowlist_exact_size`, and the I17 LAN-admitted set.
- **`audit:changelog`** — each file in `docs/changelog.d/` is one well-formed entry (`docs/changelog.d/README.md`). A PR adds its entry there and never edits `docs/CHANGELOG.md`; the release bot moves the entries after each release.
- **`audit:doc-refs`** — every `[text](path)` link and backtick path in CLAUDE/GEMINI, **all of `docs/`** and `.claude/{commands,agents}/*.md` must resolve on this branch. `DOCS_EXCLUDED_PREFIXES` in the script names the few docs deliberately out of scope (the dated CHANGELOG, the forward-looking roadmap, upstream-repo paths, generated audit artifacts) and why. A link to a `#section` must name a heading of the target; that is checked in every document but the dated record, and for the documentation site's links to `github.com/nimbus-agent/Nimbus/blob/main/…`.
- **`audit:workflow-lint`** — parses every workflow, rejects a `run:` body line at column 0 (which silently invalidates the file: GitHub records a run with ZERO jobs and no log), `bash -n`s every bash body, and requires **`timeout-minutes` on every job that has `steps:`**. Without a cap a job inherits GitHub's 360-minute default, so a wedged step burns a six-hour runner slot; reusable-workflow callers (`uses:`) are skipped because GitHub rejects the key on them. A step that mints an app token (`create-github-app-token`) must name its permissions with `permission-*` inputs, or the token carries all that the app has.
- **`audit:action-sha-pins`** — asserts every third-party `uses:` in `.github/workflows` is pinned to a full 40-hex SHA (the org **requires** SHA-pinning; an unpinned tag ref is rejected at run time). Local `./` and reusable-workflow refs are exempt.
- **`audit:workflow-run-triggers`** — asserts every `workflow_run` consumer names only upstream workflows that an outside contributor cannot fire (allowlist: `push`, `workflow_dispatch`, `schedule`). `publish-package-managers.yml` / `publish-linux-repo.yml` check out `workflow_run.head_sha` with release secrets in scope; that is safe **only** because their sole upstream ("Release") runs on tag push. Adding `pull_request` to an upstream turns them into a live pwn-request — this gate reds instead.
