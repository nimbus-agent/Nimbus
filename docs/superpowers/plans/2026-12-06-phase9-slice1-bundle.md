# Phase 9 Slice 1 — Bundle: Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** The Tauri desktop app builds on all four release targets with the gateway, the CLI and their native sidecars inside it, as unsigned workflow artifacts from a new `release-desktop.yml`; one version number across every package.

**Architecture:** The gateway and CLI binaries already built by `release.yml` are staged into `packages/ui/src-tauri/binaries/` under Tauri's `<name>-<target-triple>` names, with their native libraries and a `nimbus-channel` marker, and declared as `externalBin` / resources / macOS frameworks in per-OS Tauri config files. The gateway learns one ordered list of sidecar directories (`NIMBUS_SIDECAR_DIR`, the executable's directory, and macOS `../Frameworks`), and the SDK's channel resolver learns a `desktop` channel read from the marker. Nothing changes at runtime for headless installs. Supervision, upgrade, update and publishing are later slices.

**Tech Stack:** Bun 1.4 / TypeScript 7 strict, Tauri 2 (Rust), GitHub Actions, release-please, `@nimbus-dev/sdk` (separate repo `nimbus-agent/nimbus-sdk`).

**Spec:** `docs/superpowers/specs/2026-12-06-phase9-desktop-distribution-design.md` (D1, D6; slice 1). Owner decisions 1–9 there are fixed.

## Global Constraints

- Non-negotiables 1–7 (CLAUDE.md); no `any`; Windows, macOS and Linux in the same PR.
- Release runners exactly: `ubuntu-24.04`, `macos-15-intel`, `macos-15`, `windows-2025`.
- New files under 500 lines; `path.join`/`os.tmpdir`, never hardcoded separators (`audit:cross-platform`).
- Every new workflow job has `timeout-minutes`; every action pinned by SHA, copied from `release.yml` (`audit:workflow-lint`).
- Headless installs behave exactly as today: no new lookup may change which file a headless binary loads when `NIMBUS_SIDECAR_DIR` is unset and the binary is not inside a `.app`.
- `NIMBUS_SANDBOX_HELPER_PATH`, when set, stays first and fail-closed (a set path that does not exist is a refusal, never a fallback).
- Desktop artifacts in this slice are workflow artifacts only: not attached to a release, no updater artifacts (`createUpdaterArtifacts` off until slice 4).
- Specs and plans are deleted from the branch before the PR merges; durable content goes to `docs/architecture.md`, `docs/roadmap.md`, `docs/CHANGELOG.md`.
- Verify with `bun run preflight:fast` plus the touched suites before every push.

**Plan decisions that refine the spec (implementer: do not "fix" these back):**
- `Cargo.toml`'s version is **not** a release-please extra-file: Tauri takes the app version from `tauri.conf.json`, and bumping `Cargo.toml` would leave `Cargo.lock`'s root entry stale (no release-please updater for it). `tauri.conf.json` and the three `package.json`s are.
- The Linux `nimbus-channel` marker is `desktop` for all three Linux bundles (one build produces `.AppImage`, `.deb` and `.rpm` from the same resources). The `.deb`/`.rpm` channel (`apt`/`yum`) is set by their `/usr/local/bin` wrapper's environment in slice 3; the env var already outranks the marker.

## Review Focus

1. **A headless binary next to a stray `nimbus-channel` or `../Frameworks`** — a `nimbus-gateway` in `~/.local/bin` must not read a marker unless it is in its own directory; a non-`.app` path ending in `Contents/MacOS` must not trigger the Frameworks fallback. Test in Task 2 (`sidecarSearchDirs` returns no Frameworks dir for `/home/u/Contents/MacOS/nimbus-gateway`) and Task 1 (marker in a parent directory is ignored).
2. **`NIMBUS_SIDECAR_DIR` set to an empty string or a relative path** — treated as unset (empty) or resolved against nothing (relative is ignored, absolute only). Test in Task 2.
3. **A marker file with trailing newline, CRLF, BOM or unknown value** — `desktop\r\n` and a UTF-8 BOM resolve to `desktop`; `nightly` resolves to `null` (falls through to path heuristics). Test in Task 1.
4. **macOS `nimbus` reached through the `~/.local/bin` symlink** (slice 3 will create it) — the marker is found relative to the **resolved** executable path, not the symlink. Test in Task 1 with an injected `realpath`.
5. **A fresh checkout running `cargo test` / `tauri dev` with no staged binaries** — must not fail opaquely: the staging script's `--dev` mode is wired into every Tauri build/check path, and a missing binary fails with a message naming `bun run desktop:stage`. Test in Task 6 (missing-input error text).

---

### Task 1: SDK — a `desktop` channel and the `nimbus-channel` marker (repo `nimbus-agent/nimbus-sdk`)

A PR in the SDK repo; merge and release it before Task 3. Follow that repo's conventions (its own tests, conformance corpus if `distribution-channel` has one, CHANGELOG, release-please). Memory note: the SDK's published surface stays dependency-free.

**Files (in nimbus-sdk):**
- Modify: `src/distribution-channel.ts`
- Test: its existing `distribution-channel` test file

**Interfaces:**
- Produces: `type DistributionChannel` gains `"desktop"`; `resolveDistributionChannel(opts?: { env?; execPath?; realpath?; readFile?: (path: string) => string | null; platform?: NodeJS.Platform })`; `CHANNEL_MARKER_FILENAME = "nimbus-channel"` exported; `channelUpgradeHint("desktop")` returns exactly `"Installed with the Nimbus desktop app — updates come through the app."`
- Precedence: env marker → `nimbus-channel` file → path heuristics.
- Marker locations, in order: `<NIMBUS_SIDECAR_DIR>/nimbus-channel` when that env value is non-empty and absolute (on Linux, Tauri puts resources in `/usr/lib/<product>/`, not beside the `/usr/bin` sidecars, so the desktop's Linux launchers in slices 2–3 set it); then, relative to `realpath(execPath)` (fall back to the unresolved path as `resolveSafely` does): `<dir>/nimbus-channel`; and, only when `platform === "darwin"` and `<dir>` ends with `.app/Contents/MacOS`, `<dir>/../Resources/nimbus-channel`. Content: strip a leading BOM, trim whitespace; accepted only if in `KNOWN_CHANNELS`.

- [ ] **Step 1: Write failing tests** — `resolves desktop from a sibling marker`; `env NIMBUS_DISTRIBUTION_CHANNEL outranks the marker`; `marker outranks the Cellar path heuristic`; `reads Contents/Resources/nimbus-channel for a darwin .app`; `ignores Resources lookup on linux and for a non-.app Contents/MacOS dir`; `NIMBUS_SIDECAR_DIR marker found before the sibling one; a relative NIMBUS_SIDECAR_DIR is ignored`; `marker found via the resolved path of a symlinked execPath` (inject `realpath` mapping `/home/u/.local/bin/nimbus` → `/Applications/Nimbus.app/Contents/MacOS/nimbus`); `"desktop\r\n" and BOM-prefixed content resolve to desktop`; `unknown marker value is ignored`; `readFile returning null or throwing is ignored`; `channelUpgradeHint("desktop")` equals the exact string above.
- [ ] **Step 2: Run them, confirm they fail.**
- [ ] **Step 3: Implement** — `fromMarker(execPath, realpath, readFile, platform)` between `fromEnv` and `fromPath`; default `readFile` wraps `readFileSync(p, "utf8")` returning `null` on any error.
- [ ] **Step 4: Run the SDK suite, confirm green.**
- [ ] **Step 5: Commit, open the PR (`feat: a desktop distribution channel read from a nimbus-channel marker`), merge when green, let release-please publish (a minor).**

### Task 2: Gateway — one ordered list of sidecar directories

**Files:**
- Create: `packages/gateway/src/platform/sidecar-dirs.ts`
- Create: `packages/gateway/src/platform/sidecar-dirs.test.ts`
- Modify: `packages/gateway/src/index/sqlite-vec-load.ts:75-80,137,200-204` (`attemptSidecar` tries each dir)
- Modify: `packages/gateway/src/platform/sqlite-runtime.ts:128-131,226-234` (`fullSqliteCandidates` uses every dir's `libsqlite3.dylib` in order, after `NIMBUS_SQLITE_PATH` overrides)
- Modify: `packages/gateway/src/platform/sandbox/win32.ts:12-18` (`helperPath`)
- Modify: `packages/gateway/src/platform/sandbox/linux-forwarder.ts:93-103` (`resolveHelperPath`)
- Test: existing tests of those four files gain the cases below

**Interfaces:**
- Produces: `export const SIDECAR_DIR_ENV = "NIMBUS_SIDECAR_DIR";` and
  `export function sidecarSearchDirs(execPath: string, env: Readonly<Record<string, string | undefined>>, platform: NodeJS.Platform, pathApi?: typeof import("node:path").posix): string[]`
  — order: `env.NIMBUS_SIDECAR_DIR` if non-empty and absolute (per `pathApi`); `dirname(execPath)`; on `darwin` only, when `dirname(execPath)` ends with `.app/Contents/MacOS`, `join(dirname, "..", "Frameworks")` normalised. No duplicates. `pathApi` defaults to `node:path` (win32 tests pass `path.win32`, linux tests `path.posix`).
- Helper precedence (spec D1): `NIMBUS_SANDBOX_HELPER_PATH` (fail-closed, unchanged) → each `sidecarSearchDirs` entry that contains the helper → Linux `/usr/lib/nimbus/bin` → Windows: the existing default path (so the "not found at" message names a path, as today).

- [ ] **Step 1: Write failing tests** in `sidecar-dirs.test.ts`: `unset env → [dirname]`; `absolute env first, then dirname`; `empty and relative env ignored`; `darwin .app → adds ../Frameworks`; `darwin non-.app Contents/MacOS → no Frameworks` (`/home/u/Contents/MacOS/x`); `linux .app-looking path → no Frameworks`; `env equal to dirname → no duplicate`; win32 `C:\Users\u\AppData\Local\Programs\Nimbus\nimbus-gateway.exe` with `pathApi = win32`.
- [ ] **Step 2: Add failing cases to the four consumers' tests**: vec0 loads from `NIMBUS_SIDECAR_DIR` when absent beside the exe; `fullSqliteCandidates` lists `<.app>/Contents/Frameworks/libsqlite3.dylib` after overrides and before Homebrew; `resolveHelperPath` with `NIMBUS_SIDECAR_DIR` holding the helper returns it, and a set-but-missing `NIMBUS_SANDBOX_HELPER_PATH` still returns `null` even when `NIMBUS_SIDECAR_DIR` has one; win32 `helperPath()` same two cases.
- [ ] **Step 3: Run** `bun test packages/gateway/src/platform/sidecar-dirs.test.ts packages/gateway/src/index/sqlite-vec-load packages/gateway/src/platform/sqlite-runtime packages/gateway/src/platform/sandbox` — expect FAIL.
- [ ] **Step 4: Implement** `sidecarSearchDirs` and route the four lookups through it. `sidecarPath`/`bundledSqlitePath` stay exported (other callers) and keep returning the beside-the-exe path.
- [ ] **Step 5: Run the same command — PASS. Run `bun run typecheck` and `bun run audit:cross-platform`.**
- [ ] **Step 6: Commit** `feat(gateway): one ordered sidecar search list, with NIMBUS_SIDECAR_DIR and the macOS Frameworks folder (Phase 9)`.

### Task 3: Pin the SDK; the updater and `nimbus update` answer the desktop channel

**Files:**
- Modify: `packages/gateway/package.json`, `packages/cli/package.json` (`@nimbus-dev/sdk` → the Task 1 release), `bun.lock`
- Test: `packages/gateway/src/updater/factory.test.ts`, `packages/cli/src/commands/update-channel.test.ts` (or the existing tests beside them)

**Interfaces:**
- Consumes: Task 1's `"desktop"` channel and hint.
- No production code change is expected: `createUpdaterFromConfig` already returns no updater for any non-null channel other than an uncorroborated `msi`, and `resolveUpdateChannel` passes non-`msi` channels through. The tests pin that.

- [ ] **Step 1: Write failing tests** — `createUpdaterFromConfig` with `_channelOverride: "desktop"` returns `undefined` and calls `onUnavailable` with the exact hint; `resolveUpdateChannel(() => "desktop")` returns `"desktop"`. (They fail to typecheck until the pin moves.)
- [ ] **Step 2: Bump the pin** with `bun add @nimbus-dev/sdk@^<new>` in both packages (check the `bun add` safety pre-flight in the `nimbus-commands` skill; confirm no root dependency was added).
- [ ] **Step 3: Run** `bun test packages/gateway/src/updater packages/cli/src/commands/update` — PASS; `bun run typecheck` clean.
- [ ] **Step 4: Commit** `chore: pin @nimbus-dev/sdk with the desktop channel`.

### Task 4: One version everywhere

**Files:**
- Modify: `.release-please-config.json` (`extra-files`)
- Modify: `packages/ui/src-tauri/tauri.conf.json:4`, `packages/ui/package.json`, `packages/gateway/package.json`, `packages/cli/package.json` (`version` → current root version, `12.3.0` at the time of writing — read `.release-please-manifest.json`)
- Modify: `scripts/structure-audit/check-release-please-manifest.ts` (`auditExtraFiles`)
- Test: `scripts/structure-audit/check-release-please-manifest.test.ts`

**Interfaces:**
- `extra-files` entries are objects: `{ "type": "json", "path": "<file>", "jsonpath": "$.version" }` for the four JSON files; existing string entries stay.
- The audit gains: every `type: "json"` extra-file's value at its `jsonpath` (only `$.version` needs supporting) equals the manifest's root version; a mismatch is reported as `<path>: version <found> != manifest <expected>`.

- [ ] **Step 1: Write failing audit tests** — `json extra-file with matching version passes`; `json extra-file with a stale version fails with the exact message`; `missing json extra-file fails`; `string extra-files are audited exactly as before`.
- [ ] **Step 2: Run** `bun test scripts/structure-audit/check-release-please-manifest.test.ts` — FAIL.
- [ ] **Step 3: Implement** the json branch in `readPackageConfigs`/`auditExtraFiles` (narrow `unknown` with `isRecord`; no `any`).
- [ ] **Step 4: Update the config and the four versions; run the test and `bun run audit:release-please`** — PASS.
- [ ] **Step 5: Commit** `build: one version across tauri.conf.json and the workspace packages`.

### Task 5: Build the Linux sandbox helper in `build-gateway`

**Files:**
- Modify: `.github/workflows/release.yml` — `build-gateway`: a Linux-only step after *Copy sqlite-vec sidecar* that runs `make -C packages/gateway/src-native/sandbox-helper`, checks `file` reports `statically linked` (the same here-string form as today), copies it to `dist/nimbus-sandbox-helper`; `Upload artifact` path list gains `dist/nimbus-sandbox-helper` (update the comment block that enumerates the per-platform entries). `publish-release` *Linux installers*: delete the `make`/`file`/`grep` lines and copy from `dist/nimbus-gateway-linux-x64/nimbus-sandbox-helper` instead.
- Create: `scripts/ci/release-sandbox-helper.test.ts`

**Interfaces:**
- Produces: the `nimbus-gateway-linux-x64` artifact contains `nimbus-sandbox-helper` (consumed by `publish-release` and Task 7).

- [ ] **Step 1: Write a failing static test** that parses `release.yml` (reuse whatever YAML parsing the existing `scripts/ci/*.test.ts` workflow tests use) and asserts: `build-gateway` has a step running `make -C packages/gateway/src-native/sandbox-helper` guarded by `matrix.target.os == 'linux'`; that step contains `statically linked`; the upload `path` includes `dist/nimbus-sandbox-helper`; `publish-release` contains no `make -C packages/gateway/src-native/sandbox-helper`.
- [ ] **Step 2: Run** `bun test scripts/ci/release-sandbox-helper.test.ts` — FAIL.
- [ ] **Step 3: Edit `release.yml`.** Note `if-no-files-found: error` only fires when no path matches; the helper's absence on non-Linux legs is fine.
- [ ] **Step 4: Run the test, `bun run audit:workflow-lint`** — PASS.
- [ ] **Step 5: Commit** `ci(release): build the Linux sandbox helper beside the gateway, once`.

### Task 6: Stage sidecars into the Tauri crate; declare them

**Files:**
- Create: `scripts/desktop/stage-desktop-sidecars.ts` (+ `.test.ts`)
- Create: `packages/ui/src-tauri/tauri.windows.conf.json`, `tauri.macos.conf.json`, `tauri.linux.conf.json`
- Modify: `packages/ui/src-tauri/tauri.conf.json` (`bundle.targets` removed from the base — set per OS; `externalBin` common entries)
- Modify: `packages/ui/src-tauri/Cargo.toml` (`[package] name = "nimbus-desktop"`; keep `[lib]` name if one is declared, else keep the crate's lib target working), `Cargo.lock` (regenerated root entry)
- Modify: `packages/ui/src-tauri/.gitignore` (add `binaries/`)
- Modify: root `package.json` (`"desktop:stage": "bun scripts/desktop/stage-desktop-sidecars.ts"`)
- Modify: `.github/actions/setup-rust-tauri/action.yml` (stage `--dev` before clippy/test), `.github/workflows/ci.yml:959,1052` (stage before `bunx tauri build`)
- Modify: `scripts/lib/preflight-gates.ts` only if a gate references the Tauri build inputs (check; the `tauri` exclusion at :224 stays)

**Interfaces:**
- Produces:
  `export interface StageInputs { platform: NodeJS.Platform; targetTriple: string; gatewayPath: string; cliPath: string; sidecarDir: string; }`
  `export interface StagePlan { copies: ReadonlyArray<{ from: string; to: string }>; marker: { path: string; content: "desktop" } }`
  `export function planDesktopStaging(inputs: StageInputs, outDir: string): StagePlan`
  CLI: `bun scripts/desktop/stage-desktop-sidecars.ts --gateway <path> --cli <path> --sidecar-dir <dir> --target-triple <triple> [--out packages/ui/src-tauri/binaries]`, and `--dev`, which compiles `nimbus-gateway` and `nimbus` for the host with `bun build --compile` (same commands as `release.yml`, no Windows PE stamping), runs `scripts/copy-vec0-sidecar.ts`, builds the host's sandbox helper (`build:sandbox-helper` / `build:sandbox-helper:win32`; macOS has none), and uses `rustc --print host-tuple` for the triple.
- Staged names (`ext` = `.exe` on win32 else empty): `nimbus-gateway-<triple><ext>`, `nimbus-<triple><ext>`, and on win32/linux `nimbus-sandbox-helper-<triple><ext>`; `vec0.dll|.dylib|.so` and (darwin) `libsqlite3.dylib` keep their names; `nimbus-channel` contains `desktop` with no newline.
- Per-OS Tauri config (merged over the base by Tauri):
  - base: `"externalBin": ["binaries/nimbus-gateway", "binaries/nimbus"]`
  - windows: `"targets": ["nsis"]`, `externalBin` adds `binaries/nimbus-sandbox-helper`, `"resources": { "binaries/vec0.dll": "vec0.dll", "binaries/nimbus-channel": "nimbus-channel" }` (lands in `$INSTDIR` beside the sidecars)
  - macos: `"targets": ["app", "dmg"]`, `"macOS": { "frameworks": ["binaries/vec0.dylib", "binaries/libsqlite3.dylib"] }`, `"resources": { "binaries/nimbus-channel": "nimbus-channel" }`
  - linux: `"targets": ["appimage", "deb", "rpm"]`, `externalBin` adds `binaries/nimbus-sandbox-helper`, `"resources": { "binaries/vec0.so": "vec0.so", "binaries/nimbus-channel": "nimbus-channel" }`, `"linux": { "deb": { … }, "rpm": { … } }` package name `nimbus-desktop` (the rest of the Linux packaging is slice 3)
  - Check each key against the Tauri 2 config schema in `packages/ui/node_modules/@tauri-apps/cli/config.schema.json`; if `frameworks` rejects bare `.dylib` paths, stop and report — do not move the dylibs to `Contents/MacOS`.

- [ ] **Step 1: Write failing tests** for `planDesktopStaging`: win32 plan names (`nimbus-gateway-x86_64-pc-windows-msvc.exe`, helper included, `vec0.dll`); darwin aarch64 plan (no helper, `libsqlite3.dylib` and `vec0.dylib` copied); linux plan (helper, `vec0.so`); marker content exactly `desktop`; a missing input path makes the CLI exit non-zero with a message that names the missing file and says to run `bun run desktop:stage -- --dev`.
- [ ] **Step 2: Run** `bun test scripts/desktop` — FAIL.
- [ ] **Step 3: Implement the script** (pure `planDesktopStaging` + a thin `main` that executes it; under 500 lines).
- [ ] **Step 4: Add the Tauri config files, the crate rename, `.gitignore`, the `desktop:stage` script and the CI/action staging steps.** Grep the repo for the old binary name `app` in E2E configs (`packages/ui` wdio/playwright configs, `ci.yml`) and update every reference.
- [ ] **Step 5: Verify locally on Windows:** `bun run desktop:stage -- --dev` then `cd packages/ui && bunx tauri build` — expect an NSIS `-setup.exe` under `src-tauri/target/release/bundle/nsis/`; install it to a temp profile is NOT required here, but list the installed-file layout from the bundle (`7z l` on the setup exe or the `target/release` dir) and confirm `nimbus-gateway.exe`, `nimbus.exe`, `nimbus-sandbox-helper.exe`, `vec0.dll`, `nimbus-channel` are siblings. Then `cd src-tauri && cargo clippy --all-targets --all-features -- -D warnings && cargo test --all-features` — PASS.
- [ ] **Step 6: Run** `bun test scripts/desktop`, `bun run preflight:fast` — PASS.
- [ ] **Step 7: Commit** `build(ui): bundle the gateway, the CLI and their sidecars into the desktop app (Phase 9)`.

### Task 7: `release-desktop.yml` — unsigned desktop builds as workflow artifacts

**Files:**
- Create: `.github/workflows/release-desktop.yml`
- Create: `scripts/ci/release-desktop-workflow.test.ts`

**Interfaces:**
- Consumes: the Release run's artifacts `nimbus-gateway-<os>`, `nimbus-cli-<os>` (Task 5 adds the Linux helper); Task 6's `desktop:stage`.
- Triggers: `workflow_run: { workflows: ["Release"], types: [completed] }` (job `if:` requires `conclusion == 'success'` and a `v`-prefixed `head_branch`); `workflow_dispatch: { inputs: { tag_name: { required: true } } }`.
- Tag: `TAG = github.event.workflow_run.head_branch || inputs.tag_name`, passed via `env` (never `${{ }}` inside `run`), validated against `^v[0-9]+\.[0-9]+\.[0-9]+(-[0-9A-Za-z.-]+)?$`.
- Artifacts in: `workflow_run` → `actions/download-artifact` with `run-id: ${{ github.event.workflow_run.id }}` and `github-token`; `workflow_dispatch` → `gh release download "$TAG"` of the archived binaries (`nimbus-headless-linux-amd64-v<v>.tar.gz`, the macOS tarballs, the Windows zip — read their exact names from `publish-release`) and extract.
- Matrix: the same four runners and `os` keys as `build-gateway`; triples `x86_64-unknown-linux-gnu`, `x86_64-apple-darwin`, `aarch64-apple-darwin`, `x86_64-pc-windows-msvc`.
- Steps per leg: harden-runner, checkout at `refs/tags/$TAG` (`persist-credentials: false`), `setup-nimbus-ci`, `setup-rust-tauri` (`run-checks: "false"`), download, `desktop:stage` with the downloaded paths, `bunx tauri build`, Linux: `sign-linux-gpg.sh` over `.AppImage`/`.deb`/`.rpm`; Windows: `scripts/sign/sign-windows.ps1` over the setup exe; macOS: `scripts/sign/sign-macos.sh` over the `.dmg` (both seams are no-ops today; pass the files so slice 7 only fills them in); upload `nimbus-desktop-<os>` workflow artifact (retention 30 days). `timeout-minutes: 60`. Permissions `contents: read`, `actions: read`.
- No `publish-desktop` job in this slice.

- [ ] **Step 1: Write a failing static test** asserting: both triggers present; every job has `timeout-minutes`; matrix runners equal `build-gateway`'s; no `${{ github.event.workflow_run.head_branch }}` or `${{ inputs.tag_name }}` appears inside a `run:` body; the tag regex check exists; each leg runs `desktop:stage` before `tauri build`; there is no `gh release upload`/`publish` step.
- [ ] **Step 2: Run** `bun test scripts/ci/release-desktop-workflow.test.ts` — FAIL.
- [ ] **Step 3: Write the workflow** (copy action SHAs from `release.yml`).
- [ ] **Step 4: Run the test, `bun run audit:workflow-lint`** — PASS.
- [ ] **Step 5: After merge (not before):** `gh workflow run release-desktop.yml -f tag_name=v<latest>` and confirm four green legs with the expected artifact contents; record the run URL in the PR thread or CHANGELOG entry.
- [ ] **Step 6: Commit** `ci: release-desktop.yml builds the unsigned desktop app on the four release targets (Phase 9)`.

### Task 8: Docs

**Files:**
- Modify: `docs/roadmap.md` § Phase 9 — the *Desktop Release Vehicle* rows: tick nothing yet except note slice 1 shipped under `build-ui` (renamed `build-desktop` in `release-desktop.yml`); replace the four Acceptance Criteria with the spec's Acceptance list; move *HITL diff view + edit-before-approve* to Phase 14 with a *(moved 2026-12-06, owner ruling)* note; mark *Track the gateway as a release-please component* superseded by the one-version rule; add the owner decisions 1–9 under the phase as a dated ruling block.
- Modify: `docs/architecture.md` — a *Desktop bundle* subsection: the staged layout per OS, `NIMBUS_SIDECAR_DIR` and the search order, the `nimbus-channel` marker and channel precedence, `release-desktop.yml`'s place in the release flow.
- Modify: `docs/CHANGELOG.md` — dated entry for slice 1.
- Modify: `docs/cli-reference.md` / `packages/docs` env-var reference if `NIMBUS_SIDECAR_DIR` belongs in an env table there (grep `NIMBUS_SANDBOX_HELPER_PATH` to find the table).
- Modify: `CLAUDE.md` and `GEMINI.md` only if the status summary became false (it does not for slice 1).

- [ ] **Step 1: Edit the docs.**
- [ ] **Step 2: Run** `bun run audit:doc-refs` and `bun run audit:status-drift` — PASS.
- [ ] **Step 3: Delete this plan and the spec from the branch** (`git rm docs/superpowers/plans/2026-12-06-phase9-slice1-bundle.md docs/superpowers/specs/2026-12-06-phase9-desktop-distribution-design.md`) — keep local copies in the scratchpad for slices 2–7 — and confirm `git diff origin/main...HEAD --stat` lists no `docs/superpowers/` path.
- [ ] **Step 4: Run** `bun run preflight:fast` and the suites touched in Tasks 2–7 — PASS.
- [ ] **Step 5: Commit** `docs: Phase 9 slice 1, the desktop bundle`, then open the PR (title `feat: bundle the gateway and CLI into the desktop app, built unsigned per OS (Phase 9 slice 1)`).
