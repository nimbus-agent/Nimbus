# Extension contract-version handshake — design

**Date:** 2026-12-09 · **Status:** draft for owner approval

## Intent

The SDK specifies a contract-version handshake ([nimbus-sdk's contract-version spec](https://github.com/nimbus-agent/nimbus-sdk/blob/main/docs/spec/negotiation/v1/contract-version.md),
RFC-0005): before any other traffic, each peer writes one frame,
`{"nimbus":"hello","contractVersions":[…]}`, both run the same negotiation, and a failure makes the
connector exit `20` and the gateway refuse to load it. The SDK has shipped the primitives since
2026-07-31 (`@nimbus-dev/sdk/ipc`, `@nimbus-dev/sdk`'s `contract-version`), and the SDK's template
scaffolder emits connectors that perform it.

**Nothing in the gateway speaks it.** Approved extensions are spawned through `@mastra/mcp`'s
`MCPClient` (`connectors/lazy-mesh/extension-slot.ts`), which speaks MCP from its first byte, and
nothing under `packages/gateway/src` calls the handshake. A connector that waits for the gateway's
hello therefore hangs forever under the only host that runs it.

**Why now.** `create-nimbus-connector` (MIT) wants to emit the handshake prologue so it can become
the org's single scaffolder (its [CONSOLIDATION document](https://github.com/nimbus-agent/create-nimbus-connector/blob/a6ab5eadea4f8cba4b477bbf525be94e61701b21/docs/CONSOLIDATION.md), precondition 1). It has deliberately
refused to, because emitting a handshake no host performs produces connectors that typecheck and
never work. This change is the host side that unblocks it.

## Goals

- An approved extension whose manifest **declares** `contractVersions` is spawned behind a
  gateway-side handshake that follows the spec: gateway hello first, the connector's hello read and
  validated, versions negotiated, the declaration checked against the hello (§7.2), refusal → the
  extension is not loaded.
- MCP traffic after a successful handshake is byte-for-byte what it is today, including any frame
  the connector sent in the same read as its hello.
- A refusal is visible to the owner with its reason token, not a silent hang or a bare "did not start".

## Non-goals

- Handshaking first-party bundled connectors (`__nimbus-connector`) or user MCP servers. None
  declares the field and none speaks the protocol.
- Doing anything with the agreed version beyond requiring that one exists. There is one contract major.
- Changing the SDK spec. The deviation below is recorded here; amending the spec is a later
  nimbus-sdk PR.
- The SDK's `permissions` array/object fork (CONSOLIDATION.md precondition 4), which is a separate
  nimbus-sdk change.

## Anti-goals (failure even if it "works")

- **Breaking any extension that runs today.** Every installed extension omits `contractVersions`;
  each must spawn exactly as it does now.
- **Weakening I15 or I43.** The connector stays inside the sandbox wrapper, and the spawn is still
  built only in `prepareSpawn`. No credential or wrapper-only value may reach the child by a new route.
- **A gateway that waits forever** on a child that never says hello.

## Decided (owner, 2026-12-09)

1. **Opt-in by declaration.** The handshake runs only when the verified manifest carries
   `contractVersions`. This **departs from spec §4**, under which an absent field means `["1"]`
   and so every connector would handshake. The literal reading would break every installed
   extension. The departure is recorded in `docs/sandbox.md` (or wherever the extension runtime is
   documented) and in the CHANGELOG entry.
2. **A gateway-owned shim, not a new MCP client.** `MCPClient` is untouched; the handshake runs in a
   new self-role process placed between `MCPClient` and the sandbox wrapper.

## Approaches considered

| Approach | Trade-off | Outcome |
| --- | --- | --- |
| **Handshake self-role shim** around the sandbox-wrapped spec | One extra process per declaring extension; `MCPClient`, the sandbox wrapper and every non-declaring spawn are untouched | **Chosen** |
| Replace `MCPClient` for extensions with the MCP SDK `Client` on a custom transport | No extra process, but it rewrites the slot's client layer (tool listing, error mapping, idle/stop) that `extension-slot.ts` builds on Mastra | Declined: blast radius |
| Handshake inside the `__nimbus-sandbox` wrapper | No new role, but the wrapper inherits stdio today, so it would have to switch to piping for this case. That is a security-critical file already at 333 lines | Declined: puts protocol logic in the confinement boundary |
| Patch or fork `@mastra/mcp`'s stdio transport | Couples the gateway to a third party's internals | Declined |

## The design

**Process chain for a declaring extension:**

```text
MCPClient ──stdio── __nimbus-handshake (gateway, unconfined) ──piped stdio── __nimbus-sandbox wrapper ── extension child (confined)
```

For a non-declaring extension the chain is exactly today's, with no handshake process.

### 1. The manifest carries the declaration

`contractVersions?: string[]` is added to the registry-format extension manifest
(`packages/registry-format`, which `extensions/manifest.ts` extends) and validated per spec §4: a
non-empty array of unique strings, each matching `^[1-9][0-9]*$`. A manifest that declares it
malformed is refused at install **and** at the spawn-time verification (the verifier re-parses the
hash-checked manifest in step 4, `readManifestTyped`). A starter pack may not declare it: it joins
`assertStarterPackShape`'s refusal list, since a starter pack has no code.

**The SDK exports no standalone validator.** `manifestContractVersions` defaults absence to `["1"]`
and validates nothing; `negotiateContractVersion` accepts duplicates; `validateManifest` would refuse
the gateway's object `permissions`. So the check is a short transcription in `registry-format`
(array, non-empty, each `/^[1-9][0-9]*$/`, unique). A test runs the SDK's own conformance corpus
against it: the `manifest/*contract-versions*` cases, read from `node_modules/@nimbus-dev/sdk` if it
ships them, otherwise transcribed as a table.

### 2. `prepareSpawn` wraps the spec once more

A new **dependency-free** module (`extensions/handshake-spec.ts`, beside `extension-launch-command.ts`
and under the same rule: no db/, vault/, ipc/ or egress/ import, because the eval graph imports it,
I49/D38) exports `wrapHandshakeSpec(spec, declaredVersions)` and the handshake env-key constants.
It returns `selfSpawn("handshake", [spec.command, ...spec.args])` with env = the inner spec's env
plus **`NIMBUS_HANDSHAKE_DECLARED`** (the declared set as JSON). The `NIMBUS_` prefix is reserved
against manifest credential env names (`RESERVED_ENV_PREFIXES`), so a manifest cannot shadow it.
The key also joins `WRAPPER_ONLY_ENV` in `sandbox-policy.ts`: the shim deletes it before spawning,
and the sandbox wrapper strips it again if it ever got past.

`extension-runtime.ts` calls it inside `prepareSpawn`, after `buildExtensionSpawnSpec`, for a
declaring manifest. I43 holds (the one place) and I15 holds (the inner spec is still the sandbox
wrapper). A new static rule, mirroring D33(a)/D38(b), confines `selfSpawn("handshake")` to
`handshake-spec.ts`, and confines that function's callers to the two spec builders.

**Where the declaration comes from.** The run path widens `VerifiedExtensionForSpawn`, carried
through `StagedExtensionForSpawn`, with the declared set from the step-4 parse. **Eval** uses the
manifest that `eval-source.ts`'s `loadEvalPackage` already parses and signature-verifies, threaded
through `EvalPackageSource` → `EvalStagedPackage` → `buildExtensionEvalSpawnSpec`. That covers all
three eval doors (`runEvalSession`, `runEvalRecordSession`, `runEvalBaselineSession`). Neither path
adds a manifest read.

### 3. The `__nimbus-handshake` role

A new `ROLE_SENTINELS.handshake`, dispatched in `index.ts` like `sandbox` (its "five roles"
comment becomes six; `entry-graph.test.ts` gains the role's graph-isolation case). Logic lives in a
pure, dependency-injected module (byte streams in, result out), so the protocol is unit-testable
without a process. A thin role entry wires it to real stdio. Neither module imports db/, vault/,
ipc/ or egress/.

**The relay never runs the SDK's line reader.** `NdjsonLineReader` keeps its buffer private,
`flushFrames()` would corrupt a split UTF-8 sequence or `\r\n`, and keeping it in the relay would
cap every later MCP frame at 1 MiB, below the gateway's 4 MiB tool-result limit. So the shim finds
the hello's line end itself: it scans the raw child-stdout bytes for the first `0x0A` (skipping
blank lines), with a 1 MiB cap on everything before that line end: the hello line and the blank
lines skipped before it together (a stream-start BOM and the hello's own CR+LF are not counted) (a stream of nothing but newlines is refused once it passes the
cap), scanned incrementally so no chunk is rescanned. It decodes only that line (stripping one
trailing `\r`). Everything after that newline is passed on **as raw bytes**.

Sequence:

1. Read and validate `NIMBUS_HANDSHAKE_DECLARED`, delete it, and spawn the inner command with
   `stdin`/`stdout` piped, `stderr` inherited and **`windowsHide: true`** (the
   `check-windows-console-hide` audit requires the literal). Attach `error` handlers to the child's
   stdin and to the shim's stdout, so an `EPIPE` becomes a refusal or a stop, never a crash.
2. **Write `encodeHello(CONTRACT_VERSIONS) + "\n"` to the child's stdin first** (§5: announce before
   reading; `encodeHello` returns no newline). Hold bytes arriving on the shim's own stdin (the
   `initialize` from `MCPClient`) in a buffer capped at 1 MiB. Overflowing the cap is a refusal.
   Nothing is forwarded until the handshake succeeds.
3. Accumulate child-stdout bytes until the first complete line, child EOF, shim-stdin EOF, a stop
   signal, or the timeout.
4. Decide, in this order: no line (`no-common-version`, §7.3 absent hello; shim-stdin EOF or a stop
   signal ends the wait at once rather than running out the timeout) → pre-hello bytes over 1 MiB (`not-json`)
   → `parseHello` (its seven §5 tokens) → `declaredVersionsMatch(declared, hello)`
   (`declaration-mismatch`: a connector whose hello contradicts its own manifest is that refusal,
   whatever the intersection) → `negotiateContractVersion(CONTRACT_VERSIONS, hello)`
   (`no-common-version` / `invalid-version`). The negotiation primitives come from the SDK root; the
   frame primitives come from `@nimbus-dev/sdk/ipc`.
5. On refusal: forward nothing to either side, write one stderr line naming the extension and the
   token, stop the child (step 7), and exit `20`.
6. On success: write the raw bytes after the hello's newline to the shim's stdout, then flush the
   held stdin buffer to the child, then pipe both directions as raw bytes with backpressure
   (`pipe`/`pipeTo`, not hand-rolled writes) until either side ends.
7. **Stopping the child, in escalation order:** always end the child's stdin first (the path every
   MCP server honours today, and how `MCPClient` stops a direct child). Then one of two ladders:
   - **Shim-stdin EOF with no signal after it** (the gateway died): wait up to 5 s for the child to
     exit → `SIGTERM` → wait 2 s → `SIGKILL`.
   - **A stop signal to the shim** (`SIGTERM`, `SIGINT`, `SIGHUP`), whether it comes first or while
     either grace above is running: `SIGTERM` the child at once, `SIGKILL` it 1.5 s later at most.
     The shim must be transparent to its parent's ladder: `MCPClient`'s stdio transport
     (`StdioClientTransport.close()`) ends stdin → 2 s → `SIGTERM` → 2 s → `SIGKILL`. With only the
     5 s ladder the shim would be `SIGKILL`ed at 4 s, before it signalled the wrapper at 5 s, and on
     Linux an EOF-ignoring extension would survive the stop (bwrap's `--die-with-parent` is tied to
     the wrapper). 1.5 s fits inside the transport's 2 s `SIGTERM`→`SIGKILL` window.

   Await the child's exit before the shim exits. The shim exits with the child's exit code, or `20`
   on a refusal.

**A pre-existing gap the shim makes more visible, and does not fix here.** The sandbox wrapper's
signal handler exits without killing its child (`sandbox-wrapper.ts`). It relies on bwrap's
`--die-with-parent`, which Linux has and macOS `sandbox-exec` does not. On Windows, terminating the
wrapper does not end `nimbus-sandbox-helper.exe`, whose job object holds the confined child. Today
that is only reached when a child ignores stdin EOF, because `MCPClient` closes stdin first. The
shim keeps that order, so the normal path, refusal included, ends through EOF exactly as today.
Only a child that ignores EOF reaches the signal step, and there the gap is the same one that
exists today. Fixing the wrapper is a change to the confinement boundary on every OS. It goes in
its own PR, filed when this one is opened, not folded in here.

**Timeout:** 30 seconds for the child's hello, timed from the moment the shim spawns the sandbox
wrapper, so it covers wrapper setup, AppContainer profile creation and a cold Bun import (spec §8
leaves the value to the supervisor). It is a constant, not config. `MCPClient`'s stdio connect
waits for the MCP request timeout, 60 s in `@mastra/mcp` 2.10.0 (`connectStdio` passes
`serverConfig.timeout ?? this.timeout`; the 3 s `DEFAULT_SERVER_CONNECT_TIMEOUT_MSEC` is the HTTP
path's). So the shim's reason fires first. Record both numbers next to the constant.

### 4. A refusal reaches the owner

A refusal exits `20` before MCP initialises, so `MCPClient` reports a connect failure and
`listToolsUnfiltered` already maps it to `ERR_EXTENSION_RUN_START_FAILED` plus a recorded
`persistent_error`. The owner must be able to see the reason token. The builder confirms whether
Mastra's error text carries the child's exit code or stderr. If it does not, the reason is still in
the gateway log through stderr, and adding a dedicated `ERR_EXTENSION_RUN_HANDSHAKE` code is the fallback.

## Reviews folded in

Two reviews read this design before planning: a builder check (2026-12-09) and an Antigravity
review (2026-12-09). Their fixes are already in the sections above. What remains below is **the
design author's call** on each point, open to the owner's correction.

- **Credentials in the unconfined shim.** This is the same posture as today: the `__nimbus-sandbox`
  wrapper is already an unconfined gateway process holding the child's full env. The shim adds no
  new holder class, passes the env through unchanged except for deleting `NIMBUS_HANDSHAKE_*`, and
  logs nothing from env.
- **The refusal reason reaches the owner.** Stderr (the gateway log) always carries it. If
  Mastra's connect error does not, there is a second channel. `NIMBUS_HANDSHAKE_REASON_FILE` names a
  path in a **gateway-owned directory** (beside `observationDir`, never under `stagePath`, which the
  confined child can write, so it could forge a reason there). The shim writes the token there on
  refusal. `PreparedExtensionSpawn` gains an optional `readRefusalReason()` plus cleanup, which
  `extension-slot.ts` calls on a start failure to raise `ERR_EXTENSION_RUN_HANDSHAKE`, and which
  deletes the file on every path (success, failure, stop). A stop can drop the reader before the
  role has decided, so a refusal the gateway caused itself (its stdin ended or it got a stop
  signal during the wait) writes no file, only the stderr line. `lazy-mesh/` sees only the
  function, never a path.
- **Manifest compatibility.** `parseExtensionManifestForRegistry` ignores unknown **top-level**
  keys, so an older gateway installs a declaring extension and spawns it **without** a handshake,
  where it hangs. Any opt-in field has this problem, and nothing on this side can fix it. It goes in
  the CHANGELOG line and the extension-authoring docs ("declaring `contractVersions` requires
  gateway ≥ the release carrying this"), and `create-nimbus-connector` will gate its prologue on
  that release. Note also that the parser already accepts an **array** `permissions` as
  `isPreT2Legacy`, which bears on CONSOLIDATION.md precondition 4.
- **Integration fixture shape.** The SDK template
  (`nimbus-sdk/tools/create-connector/templates/typescript/main.ts`) is the canonical connector
  side: `performHandshake` with a caller-supplied reader, then an MCP stdio transport fed the replayed
  bytes. The fixture follows it, so the test exercises the connector shape that actually ships.

## Verification

- **Unit, protocol module (injected byte streams):** success; the hello plus a complete MCP frame in
  one chunk; the hello plus a **partial** frame, a split multi-byte UTF-8 sequence and a split `\r`
  right after it (all passed through byte-identical); an MCP frame over 1 MiB after success (proves
  the raw relay); each of the seven §5 tokens; a first line, or a run of blank lines, over 1 MiB with no newline (refused
  `not-json`, no throw); declaration mismatch, and a hello that is **both** mismatched and
  non-intersecting (reports `declaration-mismatch`, per the pinned order); no common version; child
  EOF with no hello; the timeout; shim-stdin EOF during the wait (refuses at once); `EPIPE` when the
  child exits before reading the gateway hello; `initialize` arriving before the handshake completes
  (held, then forwarded in order); a held-stdin overflow; nothing forwarded on any refusal; the
  gateway hello is newline-terminated.

- **Unit, manifest (`registry-format`):** `[]`, non-array, `"0"`, `"01"`, `"١"`, `["1","1"]`, a
  starter pack declaring it, and absent (still parses, no declaration). Plus the SDK
  conformance-corpus cases.
- **Integration (real Bun subprocesses, no mocks):** a fixture extension in the SDK-template shape
  is listed and called through `ExtensionSlots`; a fixture that declares but never says hello is
  refused with its token; a non-declaring fixture spawns with no handshake process in its chain;
  **no wrapper or extension process survives** a slot stop, a refusal, or a timeout (normal,
  EOF-honouring children); an eval session over a declaring fixture succeeds, and one over a
  refusing fixture fails by name.
- **Spawn spec and invariants:** non-declaring manifests produce a spec byte-identical to today's (a
  regression test); declaring ones wrap exactly once; `NIMBUS_HANDSHAKE_*` never reaches the child's
  env; `readVerifiedExtensionForSpawn` refuses a malformed on-disk declaration;
  `i49-extension-eval.test.ts` and `entry-graph.test.ts` cover the new module and role; the new
  static confinement rule has its positive and negative cases.
- `bun run preflight` green, including `check-windows-console-hide` and the static invariant rules.

## Left to the builder

- Exact file names and placement, consistent with `nimbus-architecture` and the 500-line file rule.
- Whether the Mastra connect error already carries the shim's stderr line, which decides whether
  the reason-file channel is built at all (verify against the installed `@mastra/mcp`; do not guess).
- The exact `docs/` home for the §4 departure note, the architecture/sandbox doc update, and the
  CHANGELOG line.
- PR type: `feat(extensions):`, not breaking (no user has to change anything).

## After this lands (other repositories)

- `create-nimbus-connector`: re-check CONSOLIDATION.md precondition 1 against the merged commit; the
  prologue then becomes buildable there (its own design).
- `nimbus-sdk`: amend spec §4 or record that a v1 host may treat absence as "does not handshake".
  Separately, the `permissions` validator fork (precondition 4).
