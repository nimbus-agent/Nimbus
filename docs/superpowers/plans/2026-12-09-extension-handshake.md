# Extension Contract-Version Handshake Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** An approved extension whose manifest declares `contractVersions` is spawned behind a
gateway-side contract-version handshake (nimbus-sdk spec `negotiation/v1/contract-version.md`). A
refusal is visible to the owner, and every non-declaring spawn stays byte-identical to today.

**Architecture:** A new `__nimbus-handshake` self-role sits between `MCPClient` and the
`__nimbus-sandbox` wrapper. A dependency-free `wrapHandshakeSpec` adds it inside `prepareSpawn` (and
the eval spec builder) only for a declaring manifest. The protocol phase is a pure module over
injected byte callbacks. The role entry owns the real process, the relay and the stop escalation.

**Tech Stack:** Bun 1.4, TypeScript strict, `node:child_process`, `@nimbus-dev/sdk@3.0.0`
(`@nimbus-dev/sdk/ipc`: `encodeHello`, `parseHello`; root: `CONTRACT_VERSIONS`,
`negotiateContractVersion`, `declaredVersionsMatch`), `bun:test`.

**Spec:** `docs/superpowers/specs/2026-12-09-extension-handshake-design.md`. Read it first; this plan
argues from it.

## Global Constraints

- The handshake runs **only** when the verified manifest declares `contractVersions`. With the field absent, there is no handshake and the spawn spec is unchanged.
- The gateway hello is `encodeHello(CONTRACT_VERSIONS) + "\n"`, written to the child **before** reading anything.
- Hello wait: `HANDSHAKE_TIMEOUT_MS = 30_000`, timed from spawning the wrapper. `@mastra/mcp` 2.10.0's stdio connect waits 60 s, so the shim fires first.
- Caps: hello line `HELLO_LINE_MAX_BYTES = 1_048_576`, held parent stdin `HELD_STDIN_MAX_BYTES = 1_048_576`. Nothing else in the relay is capped.
- Refusal: forward nothing, one stderr line `nimbus-gateway: handshake refused for <label>: <token>`, stop the child, exit **20**.
- Decision order: no line → over-cap line → `parseHello` → `declaredVersionsMatch` → `negotiateContractVersion`.
- Stop escalation: end child stdin first. Stdin EOF with no signal: → 5 000 ms → `SIGTERM` → 2 000 ms → `SIGKILL`. A stop signal to the role (first, or during either grace): `SIGTERM` at once → 1 500 ms → `SIGKILL` (inside `StdioClientTransport.close()`'s 2 s `SIGTERM`→`SIGKILL` window). Await the child's exit.
- Env keys: `NIMBUS_HANDSHAKE_DECLARED` (JSON array), `NIMBUS_HANDSHAKE_REASON_FILE` (absolute path), and `NIMBUS_HANDSHAKE_LABEL` (the `<label>` in the stderr line: the extension id on the run path, `eval.<serviceId>` on eval; absent means `extension`). All three are deleted by the shim and all three are in `WRAPPER_ONLY_ENV`.
- **File-size ratchet** (`audit:file-size`): a file listed in `docs/structure-audit/file-size-baseline.json` may not grow by one line. These files are at their caps today and get **no added lines**: `registry-format/src/manifest.ts`, `manifest.test.ts`, `gateway/src/extensions/verified-extension.ts`, `extension-runtime.test.ts`, `security-invariants/i43-extension-spawn.test.ts`, `connectors/lazy-mesh/mesh-extension-slot.test.ts`, `security-invariants/i49-extension-eval.test.ts`, `scripts/structure-audit/check-nimbus-invariants.test.ts`. New tests go in **new sibling files**. A capped production file that must change first sheds a cohesive block into a new module (net ≤ its cap), then `bun run audit:file-size --update` lowers its baseline. Check every touched file with `bun run audit:file-size` before each commit.
- **Coverage floor:** fixtures live under `__fixtures__/` (double underscores; `scripts/coverage-floor/check.ts` skips only that). Code reached only through a spawned subprocess earns no coverage, so the role's process entry is a thin exact-path exclusion (beside `sandbox-wrapper.ts` in `scripts/coverage-floor/exclusions.ts`, mirrored in `sonar-project.properties` for `audit:exclusion-parity`), and all of its logic lives in modules tested in-process.
- **No new D-number.** The static rule is **D33(d)**, a sub-clause of I43's D33, so the `D10–D52` ceiling `audit:status-drift` checks does not move. It is documented in the I43 section of `docs/SECURITY-INVARIANTS.md`.
- Every gateway spawn passes the literal `windowsHide: true` (`scripts/audit/check-windows-console-hide.ts`).
- No `any`; `unknown` for external data. DI over `mock.module`. New files under 500 lines. `path.join`, never hardcoded separators.
- The protocol and spec modules import no `db/`, `vault/`, `ipc/` or `egress/` module (I49/D38: the eval graph imports the spec module).
- Do not modify `platform/sandbox/sandbox-wrapper.ts`'s signal handling (the design's "pre-existing gap" belongs in a separate PR).
- Conventional Commits; PR title `feat(extensions): …`, not breaking. Run `bun run preflight:fast` before each commit, and `bun run preflight` before the PR.

## Review Focus

1. **A connector library prints a banner to stdout before the hello.** Expect a clean `not-json` refusal and exit 20, never a hang and never MCP traffic. (Task 2: `refuses a banner line before the hello`.)
2. **Windows CRLF.** A hello ending `\r\n`, and a `\r\n` split across chunks, still parse, and the bytes after are passed on unchanged. (Task 2.)
3. **The gateway stops or idles out an extension mid-handshake.** Expect an immediate refusal, no 30 s wait, and no surviving child. (Task 4: `stop during the wait ends at once with no survivors`.)
4. **A large tool result right after the handshake.** A 2 MiB MCP frame arriving in the same chunk as the hello passes through intact. (Task 4: `relays a 2 MiB frame that followed the hello`.)
5. **A restart while the previous shim is still stopping.** Expect `previousChildGone` to resolve, because the shim exits within the escalation bound, and the next spawn to succeed. (Task 6: `re-spawn after stop succeeds`.)

---

### Task 1: `contractVersions` in the registry-format manifest

**Files:**

- Create: `packages/registry-format/src/contract-versions.ts`
- Create: one new module that takes a cohesive block out of `manifest.ts` to make room (e.g. the credentials parsing around `RESERVED_ENV_PREFIXES`/`parseCredentials`, ~:246–:340; pick whichever block moves with the fewest imports)
- Modify: `packages/registry-format/src/manifest.ts` (the `ExtensionManifest` type at :71; `parseExtensionManifestForRegistry` at ~:468; `assertStarterPackShape` at ~:388); `packages/registry-format/src/index.ts` (re-export `parseContractVersions`)
- Test: `packages/registry-format/src/contract-versions.test.ts`, `packages/registry-format/src/manifest-contract-versions.test.ts` (new; `manifest.test.ts` is capped)

**Interfaces:**

- Produces: `parseContractVersions(value: unknown): readonly string[] | undefined` (undefined when absent; throws `Error("extension manifest contractVersions …")` when malformed), exported from `@nimbus-dev/registry-format`; `ExtensionManifest.contractVersions?: readonly string[]`.

- [ ] **Step 1: Move the chosen block out of `manifest.ts` unchanged.** Run `bun test packages/registry-format` (expect PASS, nothing changed), then `bun run audit:file-size --update`.
- [ ] **Step 2: Write failing tests.** In `contract-versions.test.ts`:
  - `undefined` → `undefined`; `["1"]` → `["1"]`; `["2","1"]` → `["2","1"]` (order kept)
  - These throw: `[]`, `"1"`, `{}`, `[1]`, `["0"]`, `["01"]`, `["1.0"]`, `[""]`, `["١"]`, `["1","1"]`
  - A table test transcribing the SDK's conformance cases from [nimbus-sdk's `docs/spec/conformance/v1/manifest/*contract-versions*.json`](https://github.com/nimbus-agent/nimbus-sdk/tree/main/docs/spec/conformance/v1/manifest) (in the SDK repository; four invalid, plus any valid case naming the field), each with its expected outcome.

  In `manifest-contract-versions.test.ts`: a manifest with `"contractVersions":["1"]` parses with `manifest.contractVersions` deep-equal to `["1"]`; one without it has no `contractVersions` key; a starter pack declaring it throws.
- [ ] **Step 3: Run** `bun test packages/registry-format`. Expected: FAIL (module not found, or a missing key).
- [ ] **Step 4: Implement** `parseContractVersions` with `/^[1-9][0-9]*$/` (the class spelled `[0-9]`, never `\d`; the header comment says why, citing spec §3). Wire it into `parseExtensionManifestForRegistry`, emitting the key only when defined, and add `contractVersions` to `assertStarterPackShape`'s refused fields.
- [ ] **Step 5: Run** `bun test packages/registry-format` and `bun run audit:file-size`. Expected: PASS.
- [ ] **Step 6: Commit** `feat(registry-format): parse and validate an extension's declared contractVersions`.

### Task 2: The pure handshake decision (`handshake-protocol.ts`)

**Files:**

- Create: `packages/gateway/src/extensions/handshake/handshake-protocol.ts`
- Test: `packages/gateway/src/extensions/handshake/handshake-protocol.test.ts`

**Interfaces:**

- Produces:
  - `HELLO_LINE_MAX_BYTES`, `HELD_STDIN_MAX_BYTES`, `HANDSHAKE_TIMEOUT_MS` (the constants above)
  - `type HandshakeRefusal = HelloRefusalReason | "no-common-version" | "declaration-mismatch"`
  - `type HelloScan = { kind: "need-more" } | { kind: "too-long" } | { kind: "line"; line: string; rest: Uint8Array }`
  - `scanHelloLine(buffered: Uint8Array): HelloScan`: skips leading empty lines (`\n` or `\r\n`); the first non-empty line, decoded UTF-8 with exactly one trailing `\r` stripped; `rest` = the raw bytes after its `\n`, as a subarray copy; `too-long` when that line's bytes exceed `HELLO_LINE_MAX_BYTES`, **whether or not** its `\n` has arrived
  - `decideHello(line: string, declared: readonly string[], local: readonly string[]): { ok: true; version: string } | { ok: false; reason: HandshakeRefusal }`, in the Global Constraints order
  - `gatewayHelloBytes(local: readonly string[]): Uint8Array` = `encodeHello(local) + "\n"`, UTF-8

- [ ] **Step 1: Write failing tests:**
  - `gatewayHelloBytes(["1"])` decodes to exactly `{"nimbus":"hello","contractVersions":["1"]}\n`
  - `scanHelloLine`: a hello plus a complete frame in one buffer gives `rest` equal to the frame's bytes; a hello plus a partial frame gives `rest` equal to the partial bytes; the hello followed by only the first byte of `"é"` (`0xC3`; the second is `0xA9`) gives `rest` ending in `0xC3`, untouched; the hello followed by `{...}\r` and then nothing gives `rest` ending in `\r`; `hello\r\n` gives `line` without `\r`; a hello split before `\n` gives `need-more`; `\n\nhello\n` gives the line; 1 048 577 bytes with no `\n` gives `too-long`; 1 048 577 bytes **followed by** `\n` also gives `too-long`
  - `decideHello`: one case per §5 token (`not-json`, `not-object`, `wrong-message`, `missing-versions`, `empty-versions`, `invalid-version`, `duplicate-version`); declared `["1"]` with hello `["1"]` gives `{ ok: true, version: "1" }`; declared `["1"]` with hello `["1","2"]` gives `declaration-mismatch`; declared `["2"]` with hello `["2"]` and local `["1"]` gives `no-common-version`; declared `["1"]` with hello `["2"]` gives `declaration-mismatch` (precedence); unknown members `{"nimbus":"hello","contractVersions":["1"],"x":1}` are accepted
  - **Review Focus 1, `refuses a banner line before the hello`:** `scanHelloLine` over `"Welcome v2\n{hello}\n"` gives the line `Welcome v2`, and `decideHello` on it gives `not-json`
- [ ] **Step 2: Run** `bun test packages/gateway/src/extensions/handshake/handshake-protocol.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement.** Import from `@nimbus-dev/sdk/ipc` and the SDK root only. Scan raw bytes for `0x0A`; never use `NdjsonLineReader` (the header comment says why: private buffer, corrupting `flushFrames`, a 1 MiB cap on every frame).
- [ ] **Step 4: Run** the same test. Expected: PASS.
- [ ] **Step 5: Commit** `feat(extensions): the contract-version handshake decision, over raw bytes`.

### Task 3: `wrapHandshakeSpec`, the env keys and static rule D33(d)

**Files:**

- Create: `packages/gateway/src/extensions/handshake-spec.ts` (dependency-free, like `extension-launch-command.ts`)
- Modify: `packages/gateway/src/platform/runtime-layout.ts:11` (add `handshake: "__nimbus-handshake"` to `ROLE_SENTINELS`)
- Modify: `packages/gateway/src/platform/sandbox/sandbox-policy.ts:224` (add the three keys to `WRAPPER_ONLY_ENV`)
- Create: `scripts/structure-audit/invariants/extension-handshake.ts` (rule **D33(d)**), registered wherever `extension-grants-eval.ts`'s rules are (that file is at 486 lines), and anchored in `scripts/structure-audit/invariants/rule-anchors.ts`. Matching follows D33(c)/D38(b): `\b`-word identifiers on `stripStringLiterals(stripComments(...))`, the role literal on comment-stripped source, test files not scanned.
  - `__nimbus-handshake` may appear only in `platform/runtime-layout.ts`.
  - `selfSpawn("handshake"` (any quote) only in `extensions/handshake-spec.ts`.
  - The identifier `wrapHandshakeSpec` only in `extensions/handshake-spec.ts`, `extensions/extension-runtime.ts` and `extensions/eval/eval-spawn-spec.ts`.
  - The STATED BOUND is the same as D33(c)'s.
- Modify: `docs/SECURITY-INVARIANTS.md`, the I43 section, to describe D33(d) beside D33(a). The ceiling line stays `D10–D52`. Run `bun run audit:status-drift`.
- Test: `packages/gateway/src/extensions/handshake-spec.test.ts`; `scripts/structure-audit/invariants/extension-handshake.test.ts` (new; `check-nimbus-invariants.test.ts` is capped), mirroring the D33 selfSpawn cases at ~:3764 of that file

**Interfaces:**

- Produces: `HANDSHAKE_DECLARED_ENV = "NIMBUS_HANDSHAKE_DECLARED"`, `HANDSHAKE_REASON_FILE_ENV = "NIMBUS_HANDSHAKE_REASON_FILE"`, `HANDSHAKE_LABEL_ENV = "NIMBUS_HANDSHAKE_LABEL"`, and `wrapHandshakeSpec(spec: ServerSpec, opts: { declared: readonly string[]; label: string; reasonFile?: string }, layout?: RuntimeLayout): ServerSpec`. It returns `selfSpawn("handshake", [spec.command, ...spec.args])` with env = the inner env plus the declared key, the label key, and the reason key when `reasonFile` is set. The process task (Task 4) reads these constants from here.

- [ ] **Step 1: Write failing tests:**
  - The wrapped command is the self-role, with the inner command and args appended verbatim.
  - The inner env is preserved and the keys are added; with no `reasonFile`, the reason key is absent.
  - `isSandboxWrapperOnlyEnv` is true for all three keys.
  - D33(d): the sanctioned sites are allowed. It refuses `selfSpawn("handshake"` (double, single, backtick) elsewhere, an aliased `import { wrapHandshakeSpec as w }` in a fourth file, and the role literal outside `runtime-layout.ts`.
- [ ] **Step 2: Run** `bun test packages/gateway/src/extensions/handshake-spec.test.ts scripts/structure-audit/invariants/extension-handshake.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** the tests, `bun run audit:status-drift`, and the `check-nimbus-invariants` script `preflight:fast` runs. Expected: PASS.
- [ ] **Step 5: Commit** `feat(extensions): wrapHandshakeSpec and static rule D33(d)`.

### Task 4: The handshake phase and process (`__nimbus-handshake`)

**Files:**

- Create: `packages/gateway/src/extensions/handshake/handshake-phase.ts` (pure orchestration over callbacks)
- Create: `packages/gateway/src/extensions/handshake/handshake-process.ts` (all the process logic, with injected dependencies, tested **in-process**: env, spawn, relay, stop, reason file, exit code)
- Create: `packages/gateway/src/extensions/handshake/handshake-role.ts`, a thin entry of **≤ 20 lines** that calls `runHandshakeProcess` with real `process`/`spawn`/`fs`. Make it an exact-path coverage exclusion in `scripts/coverage-floor/exclusions.ts` (beside `sandbox-wrapper.ts`, with a one-line reason), mirrored in `sonar-project.properties`.
- Modify: `packages/gateway/src/index.ts` (dispatch mirroring the `sandbox` branch; the "five roles" comment becomes six)
- Modify: `packages/gateway/src/entry-graph.test.ts` (the role's graph: no `db/`, `vault/`, `ipc/`, `egress/`, `gateway-main.ts`; check its line count against the baseline first, and use a sibling file if it is capped)
- Test: `handshake-phase.test.ts`, `handshake-process.test.ts` (in-process, real child processes spawned from the test), `handshake-role.e2e.test.ts` (one smoke test through `bun src/index.ts __nimbus-handshake`), all in `packages/gateway/src/extensions/handshake/`
- Fixture: `packages/gateway/src/extensions/handshake/__fixtures__/hello-child.ts`. Its mode comes from argv: `speak` (SDK `performHandshake` with its own reader, then echoes each later stdin line to stdout prefixed `echo:`, and prints any `NIMBUS_HANDSHAKE*` env key names to stderr), `banner`, `silent-exit`, `ignore-eof` (never says hello, ignores stdin EOF), `big` (says hello and writes a 2 MiB line in the same `write`). Every mode writes `pid=<n>\n` to stderr first.

**Interfaces:**

- Consumes: everything Task 2 produces; the three env-key constants from `handshake-spec.ts` (Task 3); `parseContractVersions` from `@nimbus-dev/registry-format` (Task 1), to validate `NIMBUS_HANDSHAKE_DECLARED`.
- Produces:
  - `interface HandshakePhaseIo { writeChild(b: Uint8Array): void; onChildData(cb: (b: Uint8Array) => void): () => void; onParentData(cb: (b: Uint8Array) => void): () => void; readonly childEnded: Promise<void>; readonly parentEnded: Promise<void>; readonly stopRequested: Promise<void> }`. `writeChild` may throw (`EPIPE`).
  - `interface HandshakePhaseResult { readonly outcome: { ok: true; version: string } | { ok: false; reason: HandshakeRefusal }; readonly childRest: Uint8Array; readonly heldParentIn: Uint8Array }`
  - `runHandshakePhase(io: HandshakePhaseIo, opts: { declared: readonly string[]; local: readonly string[]; timeoutMs: number }): Promise<HandshakePhaseResult>`. It writes the gateway hello first. It refuses `no-common-version` at once on a `writeChild` throw, child end, parent end, stop, timeout or held-stdin overflow before a line. It unsubscribes both listeners **synchronously in the same callback that decides**, before resolving.
  - `interface HandshakeProcessDeps { env: Record<string, string | undefined>; spawn: typeof import("node:child_process").spawn; parentIn: NodeJS.ReadableStream; parentOut: NodeJS.WritableStream; onStopSignal(cb: () => void): void; writeReasonFile(path: string, token: string): void; stderr(line: string): void; timeoutMs: number; stopBounds: { eofGraceMs: number; termGraceMs: number; signalGraceMs: number } }`
  - `runHandshakeProcess(args: readonly string[], deps: HandshakeProcessDeps): Promise<number>`, which resolves the exit code: 20 on a refusal, the child's code otherwise, 2 when the declaration is missing or malformed
  - `stopChild(child: ChildProcess, bounds: { eofGraceMs: number; termGraceMs: number; signalGraceMs: number }, signalled?: Promise<void>): Promise<number | null>` (a `signalled` that fires switches to the signal ladder)
  - The role entry: `runHandshakeRole(args: readonly string[]): Promise<never>`. It passes `HANDSHAKE_TIMEOUT_MS`, `{ eofGraceMs: 5_000, termGraceMs: 2_000, signalGraceMs: 1_500 }`, and registers `SIGTERM`/`SIGINT`, plus `SIGHUP` only when `process.platform !== "win32"`.

- [ ] **Step 1: Write failing phase tests** (fake io, `timeoutMs: 50`):
  - The gateway hello is written before any child data is consumed.
  - Parent data arriving first is held and returned in `heldParentIn`, in order.
  - Success returns `childRest` from Task 2's scan.
  - Each early end (child, parent, stop, timeout) refuses `no-common-version` without waiting past its trigger.
  - **`EPIPE`, deterministic:** a `writeChild` that throws `Object.assign(new Error("write EPIPE"), { code: "EPIPE" })` gives a `no-common-version` refusal, and no throw escapes.
  - A held-stdin overflow refuses.
  - Data delivered to either callback **after** resolution is never seen, because both unsubscribe functions were called first.
- [ ] **Step 2: Write failing process tests** (in-process: real `spawn` of `bun <fixture> <mode>`, `PassThrough` streams for the parent, `stopBounds: { eofGraceMs: 300, termGraceMs: 300 }`, `timeoutMs: 2_000`, and the fixture's pid read from its stderr; deps.spawn wraps the real `spawn`, with the child's stderr piped so the test can read `pid=`):
  - `speak`: write `{"jsonrpc":"2.0","id":1}\n` to `parentIn` **before** the handshake completes; expect `parentOut` to yield `echo:{"jsonrpc":"2.0","id":1}`. Ending `parentIn` resolves the exit code 0. The fixture's stderr lists no `NIMBUS_HANDSHAKE*` key.
  - `banner`: resolves 20; `stderr` got `nimbus-gateway: handshake refused for <label>: not-json`, with the label from `NIMBUS_HANDSHAKE_LABEL`; `parentOut` got nothing; `writeReasonFile` was called with `not-json`.
  - `silent-exit`: resolves 20 with `no-common-version`.
  - **Review Focus 4, `relays a 2 MiB frame that followed the hello`:** `big` yields one `parentOut` line of exactly 2 097 152 bytes, and the exit code resolves only after `parentOut` received all of it.
  - **Review Focus 3, `stop during the wait ends at once with no survivors`:** with `ignore-eof`, wait for the `pid=` line, then fire `onStopSignal`. It resolves within 5 s, and `process.kill(pid, 0)` then throws.
  - `stopChild` against `ignore-eof` escalates to a signal after `eofGraceMs`, and against `speak` returns after the EOF alone.
  - A missing `NIMBUS_HANDSHAKE_DECLARED` resolves 2; `'["01"]'` resolves 2.
- [ ] **Step 3: Write the one role smoke test** (`handshake-role.e2e.test.ts`): spawn `bun <gateway>/src/index.ts __nimbus-handshake bun <fixture> banner` with `windowsHide: true` and `NIMBUS_HANDSHAKE_DECLARED='["1"]'`. Expect exit code 20 within 15 s.
- [ ] **Step 4: Run** `bun test packages/gateway/src/extensions/handshake packages/gateway/src/entry-graph.test.ts`. Expected: FAIL.
- [ ] **Step 5: Implement.**
  - **Spawn:** `stdio: ["pipe", "pipe", "inherit"]` (tests may inject a spawn that pipes stderr), with the literal `windowsHide: true`, and `error` listeners on `child.stdin` and `parentOut`.
  - **Handoff:** when the hello line is found, `child.stdout.pause()` and `parentIn.pause()` happen in the deciding callback. On success, write `childRest`, flush `heldParentIn`, then `child.stdout.pipe(parentOut, { end: false })` and `parentIn.pipe(child.stdin)`, then resume both.
  - **Stop and exit handlers:** these are attached **only after** a successful phase; during the phase, stop and parent-end belong to the phase.
  - **Normal exit:** wait for `child.stdout` `'end'`, then for `parentOut`'s write callback to flush, before resolving the child's code.
  - **Refusal:** `writeReasonFile` runs only when `NIMBUS_HANDSHAKE_REASON_FILE` is set (it does `mkdirSync(dirname, { recursive: true, mode: 0o700 })`, then writes), then `stopChild`, then resolve 20.
  - The header comment records the stop order and why it matches `MCPClient` (stdin first).
- [ ] **Step 6: Run** the tests, then `bun run audit:coverage-floor` (or the `preflight:fast` step that runs it). Expected: PASS. Note in the commit body which OS ran them.
- [ ] **Step 7: Commit** `feat(extensions): the __nimbus-handshake self-role`.

### Task 5: The run path: the declaration reaches `prepareSpawn`, and a refusal reaches the owner

**Files:**

- Modify: `packages/gateway/src/extensions/verified-extension.ts` (capped at 540). First move one cohesive helper block (e.g. the step-6 publisher-signature check, `assertPublisherSignature`, ~:316–:360) into a new sibling module and `--update` the baseline. Then add `readonly contractVersions?: readonly string[]` to `VerifiedExtensionForSpawn` (~:45), taken from the step-4 `readManifestTyped` result in the return at ~:470. `StagedExtensionForSpawn` inherits it.
- Modify: `packages/gateway/src/extensions/extension-runtime.ts`:
  - `ExtensionSlotSourceDeps` gains an **optional** `readonly handshakeReasonDir?: string`, so the four existing test constructions compile unchanged.
  - `prepareSpawn` wraps a declaring spec with `label: verified.extensionId`.
  - When the dir is set, it runs `mkdirSync(handshakeReasonDir, { recursive: true, mode: 0o700 })`, passes a reason path, and returns the reader.
- Modify: `packages/gateway/src/connectors/lazy-mesh/extension-slot-source.ts` (`PreparedExtensionSpawn` gains `readHandshakeRefusal?(): string | undefined`; type-only, so the coverage note there still holds)
- Modify: `packages/gateway/src/connectors/lazy-mesh/extension-slot.ts`:
  - Keep a `Map<string, () => string | undefined>` of readers per service id, set in `connectSlot`.
  - In `listToolsUnfiltered`'s failure branch: **take the reader out of the map before** `await this.host.stopLazyClient(key)`, because `stopLazyClient` runs `forgetService` synchronously. Call it **after** `stopLazyClient` resolves, once the shim has exited and the file is complete. A token raises `ERR_EXTENSION_RUN_HANDSHAKE` with message `` `${serviceId} refused the contract handshake: ${token}` ``; `undefined` keeps `ERR_EXTENSION_RUN_START_FAILED`.
  - `forgetService` calls any reader still in the map (which deletes a stray file) and drops the entry.
- Modify: `packages/gateway/src/extensions/run-grant-error.ts` (add `"ERR_EXTENSION_RUN_HANDSHAKE"`)
- Modify: `packages/gateway/src/platform/assemble/scheduler-mesh.ts:358`: pass `handshakeReasonDir: join(<dataDir>, "extension-handshake")`, a sibling of `observationDir` and never under the sandbox dir. Read the file for the data-dir variable it already uses for `observationDir`.
- Test (new files; the existing ones are capped): `packages/gateway/src/extensions/extension-runtime-handshake.test.ts`, `packages/gateway/src/security-invariants/i43-extension-handshake.test.ts`, and `packages/gateway/src/connectors/lazy-mesh/mesh-extension-slot-handshake.test.ts`, modelled on `mesh-extension-slot.test.ts`'s setup

**Interfaces:**

- Consumes: Task 1 `ExtensionManifest.contractVersions`, Task 3 `wrapHandshakeSpec`.
- Produces: `PreparedExtensionSpawn.readHandshakeRefusal`. The reason file is ``join(handshakeReasonDir, `${serviceId}.${Date.now()}.${randomUUID().slice(0, 8)}`)``. The reader reads, trims, deletes and returns the token, or `undefined` when there is no file; it never throws. `discard()` also deletes the file.

- [ ] **Step 1: Write failing tests:**
  - **Regression:** a non-declaring verified extension's `prepareSpawn` spec deep-equals today's `buildExtensionSpawnSpec` output, and there is no `readHandshakeRefusal`.
  - A declaring one's spec command is the handshake self-role, and its args end with the sandbox-wrapped command and args. Its env holds `NIMBUS_HANDSHAKE_DECLARED='["1"]'`, `NIMBUS_HANDSHAKE_LABEL=<extensionId>`, and a reason path under `handshakeReasonDir`, which now exists.
  - The same with no `handshakeReasonDir`: wrapped, but with no reason key and no reader.
  - `readVerifiedExtensionForSpawn` refuses `ERR_EXTENSION_RUN_UNVERIFIED` for an on-disk `"contractVersions":["01"]` (its hash recomputed so step 3 passes).
  - Slot, with a fake client whose `listToolsWithErrors` returns an error and a fake host whose `stopLazyClient` calls `forgetService` synchronously, as `MeshCore` does:
    - a reader returning `"declaration-mismatch"` gives a listing that rejects `ERR_EXTENSION_RUN_HANDSHAKE`, and the health row records that code
    - a reader returning `undefined` gives `ERR_EXTENSION_RUN_START_FAILED`, as before
  - **Review Focus 5 (unit half):** after `stopExtensionClient`, the reader for that service id has been called once and is gone.
- [ ] **Step 2: Run** the three new test files. Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** them, plus `bun test packages/gateway/src/security-invariants packages/gateway/src/extensions packages/gateway/src/connectors/lazy-mesh`, `bun run typecheck` and `bun run audit:file-size`. Expected: PASS.
- [ ] **Step 5: Commit** `feat(extensions): handshake a declaring extension's spawn and surface its refusal`.

### Task 6: Eval, end to end, and the docs

**Files:**

- Modify: `packages/gateway/src/extensions/eval/eval-source.ts`. `EvalPackageSource` gains `readonly contractVersions?: readonly string[]`, taken from the already-verified `manifest` in `loadEvalPackage` (~:199). `stageEvalPackage` (:264) copies it into the `EvalStagedPackage` it returns. `eval-runtime.ts` is **not** touched.
- Modify: `packages/gateway/src/extensions/eval/eval-spawn-spec.ts`. `EvalStagedPackage` gains the field, and `buildExtensionEvalSpawnSpec` wraps a declaring package with `` label: `eval.${s.serviceId}` ``, no reason file.
- Test (new files): `packages/gateway/src/extensions/eval/eval-spawn-spec-handshake.test.ts`, `packages/gateway/src/security-invariants/i49-eval-handshake.test.ts` (the eval graph, now with `handshake-spec.ts` in it, still reaches no `db/`, `vault/`, `ipc/`, `egress/` or `extension-runtime.ts`; reuse the graph walk `i49-extension-eval.test.ts` uses), and `packages/gateway/test/e2e/extension-handshake.e2e.test.ts` plus `packages/gateway/test/e2e/_fixtures/handshake-fixture-package.ts`. Model the e2e on `extension-runtime.e2e.test.ts`'s install → approve → list → call flow and its bundled fixture (`test/` is outside the coverage source scan). The fixture is the SDK-template shape (`nimbus-sdk/tools/create-connector/templates/typescript/main.ts`) with an `echo` tool returning `process.pid`, plus a `bad-hello` variant that writes `not json\n` first.
- Modify docs:
  - `docs/CHANGELOG.md`: a dated entry naming the opt-in, the §4 departure, and "declaring requires this gateway release or later"
  - the extension-runtime section of `docs/sandbox.md`: the process chain, the three env keys, exit 20, `ERR_EXTENSION_RUN_HANDSHAKE`
  - `docs/architecture.md`'s self-role list, if it enumerates roles
  - Run `bun run audit:doc-refs` and `bun run audit:status-drift`.

**Interfaces:**

- Consumes: Tasks 1, 3 and 5.

- [ ] **Step 1: Write failing tests:**
  - A declaring `EvalStagedPackage` is wrapped with label `eval.<serviceId>`; a non-declaring one is byte-identical to today.
  - The i49 graph test.
  - e2e:
    - The declaring fixture lists tools, and `echo` returns a pid.
    - After `extension.disable`, that pid is gone.
    - Enabling again and listing spawns again (**Review Focus 5, `re-spawn after stop succeeds`**).
    - The `bad-hello` fixture's listing rejects with `ERR_EXTENSION_RUN_HANDSHAKE` and `not-json` in the message.
    - An eval session over the declaring fixture completes.
    - An eval over `bad-hello` rejects with `EvalRunError` code **`ERR_EVAL_START_FAILED`** specifically.
- [ ] **Step 2: Run** `bun test packages/gateway/src/extensions/eval packages/gateway/src/security-invariants/i49-eval-handshake.test.ts packages/gateway/test/e2e/extension-handshake.e2e.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement**, and write the docs.
- [ ] **Step 4: Run** the tests, then `bun run preflight`. Expected: PASS, every gate. If a gate is Linux-only or slow on this machine, say so in the PR rather than skipping it.
- [ ] **Step 5: Commit** `feat(extensions): handshake in eval, end-to-end coverage and docs`.
