# Nimbus Gateway: Process Lifecycle

Part of [Nimbus Architecture](../architecture.md).

## Startup Sequence and Failure Modes

```text
1.  Detect platform → instantiate PlatformServices (PAL)
    ✗ Unsupported platform → fatal: Gateway exits with error

2.  Open bun:sqlite database → run pending migrations
    → Before the first pending migration: write ONE compressed pre-migration backup to
      <dataDir>/backups/ (none for a fresh database at version 0: nothing to restore)
    → Then, after a desktop update to this version, record that backup in update-state.json
      (Phase 9 slice 4c-2); a record that cannot be written stops the boot before any step
    → A fresh database (version 0, nothing but the migrations ledger) builds with
      PRAGMA synchronous = OFF — no flush per step — then restores the connection's level and
      checkpoints the WAL before returning; an upgrade keeps a flush per step
    → On migration failure: restore from backup, mark migration 'failed', exit with actionable error
    ✗ DB locked or corrupt → fatal: Gateway exits; user notified via stderr
    ✗ Backup write fails → migration aborted (never proceed without backup)

3.  Verify extension integrity → SHA-256 check all installed manifests
    ✗ Manifest mismatch → degraded: affected extension disabled, others continue
    ✓ Missing manifest (extension removed externally) → degraded: a warning is logged; the registry row stays

4.  Initialize Secure Vault → test keystore availability
    ✗ Keystore unavailable (e.g. no libsecret session) → fatal on Linux headless
      (the opt-in sealed vault needs no keyring; its own failures are fatal too);
      on macOS nothing is tested at startup; a locked keychain fails Vault calls, with no wait

5.  Load connector registry → check credential availability per connector
    ✗ Missing credentials for a connector → connector marked "unauthenticated";
      Gateway continues; connector excluded from mesh until auth

6.  Spawn MCP server processes (first-party + enabled extensions)
    ✗ MCP server fails to start → connector marked "error"; others continue
    (Lazy mesh: servers, extensions included, spawn on first use, not at startup)

7.  Build the Mastra agents (only with a cloud vendor enabled); tools are assembled per turn

8.  Start background sync scheduler

9.  Bind IPC socket / named pipe (owner-only permissions)
    ✗ Socket already in use → check for stale lock; if stale, remove and retry;
      if another Gateway instance is running, exit with guidance

10. Emit "ready" → CLI and UI clients can now connect
```

The Gateway is designed to start in a degraded state rather than fail completely when individual connectors or extensions are unavailable. Only database failures and platform initialization failures are fatal.

## Layered config

Settings resolve through ONE reader per config directory (`packages/gateway/src/config/layered-config.ts`), so every setting follows the active profile. Layers, lowest to highest: code defaults, pack layers, team baseline (an empty slot), `nimbus.toml`, then `nimbus.<profile>.toml` (the `default` profile has no profile layer: its file is `nimbus.toml` itself, never a `nimbus.default.toml`). The profile is chosen once at gateway boot (`packages/gateway/src/config/active-profile.ts`): explicit, then `NIMBUS_PROFILE`, then the `.nimbus-profile` marker, then `default`; names match `/^[a-z0-9_-]{1,32}$/i` (case-insensitive, so `Work` is valid) and an invalid name stops boot. `packages/gateway/src/config/layered-merge.ts` merges scalars per key and plain tables key by key (including `[glossary.terms]` and `[glossary.synonyms]`); any `[[x]]` array is replaced whole by the highest layer that defines it, except `[[fleet.job]]`, which merges by name. A malformed header is fenced behind a `[__nimbus_unparsed__]` sentinel instead of failing the merge. The reader compares file content for freshness, so an edit takes effect on the next per-call read; a consumer that reads its settings once at boot keeps them until a restart, and of those boot-time consumers only the fleet (`fleet/fleet-supervisor.ts`) and the on-call push `enabled` reader (`oncall-push/push-live-enabled.ts`) reload; ten `NIMBUS_*` env overrides (`packages/gateway/src/config/config-env-overrides.ts`) apply on top. `config.explain` and `nimbus config explain` report the layer each value came from. Static rule D35 keeps config reads inside the reader: it forbids building a `nimbus.toml` path, or calling `resolveNimbusTomlForProfile` or a `load*FromPath` loader, elsewhere under `packages/gateway/src/`.

**Pack layers.** A pack layer is a TOML fragment at `<configDir>/packs/<profile>/<id>.toml`, listed in that profile directory's `active.json` (`{"version":1,"packs":[...]}`); it sits below `nimbus.toml` in the merge order, so the user's own files always win. `packs/pack-layer-store.ts` owns the files and `config/pack-settable.ts` is the allowlist: `[fleet]` `enabled`/`min_idle_seconds`/`require_ac_power`/`retention_days`, `[[fleet.job]]`, `[decisions]` `min_confidence`, `[oncall.push]` `enabled`, `[agents]` `visible` (a list key: the lists from every active pack are unioned, and it is never conflict-checked), and since Phase 7 slice 7 three cost defaults: `[cost] internal_envs`, `[[cost.rule]]` and `[[cost.report]]`. These are checked by the real cost compiler (`config/pack-cost-check.ts` runs `resolveCostConfig` over the pack's own cost sections), never `[[cost.report.channel]]`, and only one active pack may set any of them. Anything else is refused. Refusal is whole-layer: one bad key refuses the whole fragment on write and skips the whole file on read. Reading never throws: a skipped pack, or an unreadable `active.json`, is recorded on the snapshot (`skippedPacks`, `packListError`) and reported with basename-safe reasons by `diag.snapshot`, `nimbus config explain` notes and `nimbus doctor`. When a pack is written (`setPackLayer`), the write is refused if another pack in the profile sets the same scalar to a different value (compared as parsed values) or contributes a `[[fleet.job]]` with the same name; equal values are accepted. The user's own files are not consulted for that check, since they override packs either way. `nimbus pack install` writes a layer behind the `pack.install` approval (I47). `[oncall.push] enabled` is the one `[oncall.push]` key that is read live: the on-call push runtime re-reads the layered value (`oncall-push/push-live-enabled.ts`) and reconciles `oncall_push_state` before publishing it, so installing or removing a pack takes effect without a restart. The live reader refuses a partial config: if a layer exists but cannot be read, the last value stands (the layered snapshot would otherwise treat that layer as absent and let a pack's `true` beat the owner's unreadable `false`), and a layer unreadable at boot starts the push disabled. The owner's own `nimbus.toml` or profile value still overrides a pack's, and every other `[oncall.push]` key is still read at boot. Each `pack.list` installed row carries `visibleAgents`: the agents that pack's `[agents] visible` makes visible, read from the installed record's manifest (never the bundled copy) and normalised, in manifest order with duplicates dropped, and `[]` when the record is unreadable or its defaults invalid; the desktop uses it, the CLI does not. Since role packs P5, installed and available rows also carry the manifest's `roles` and `suggestedConnectors` (available rows also `visibleAgents`), from which `nimbus init` builds its "What do you do?" choices — matched on `roles` tags, never on a pack id.

**Agent visibility and the catalog.** `[agents] visible` is a pack-settable list (unioned across packs); the owner's `nimbus.toml` and profile file add `show` and `hide` (`catalog/agent-visibility.ts`). The set starts as every agent, or the union of the packs' lists when any pack sets one; per agent the highest user layer that names it decides, `hide` beating `show` within a layer; `visible` in a user file is ignored and `config explain` says so; unknown names are reported, not fatal. This is presentation only: no gate, dispatcher, HTTP route, MCP tool, fleet or ChatOps path reads it, so hiding an agent never refuses a call, and the `agents-rpc.ts` validators stay the only enforcement. `catalog.list` (`ipc/catalog-rpc.ts`, `catalog/catalog-list.ts`) returns the agents with `visible`, the connectors (built-in, installed extensions, owner-registered MCP servers; owner-added text is returned raw and the CLI strips control characters) and the visibility summary. It is LAN-forbidden and, since the role-packs desktop change, on the Tauri allowlist as a read; `nimbus catalog` and the desktop's agent pages are its clients.

## AbortController scope in `engine.cancelStream`

**Source:** `packages/gateway/src/ipc/server/inline-handlers.ts`, `packages/gateway/src/llm/ask-stopped.ts`

Since 2026-12-25 the `AbortSignal` of `engine.cancelStream` goes through the turn to the model request, so a stop closes the request to Ollama, llama.cpp, a cloud model or the agent. A stop is an `AskStoppedError`, never taken for a failed call: no other model is tried, no further planned action starts, and the stopped turn is not saved in the session. An action already running, or a question already waiting for approval, is not withdrawn. `agent.invoke` (`nimbus ask` in the terminal) has no stop.

## Cancellation boundary in `workflow.cancel`

**Source:** `packages/gateway/src/automation/workflow-runner.ts:283`, `packages/gateway/src/ipc/workflow-cancel.ts:50` — added 2026-08-12

**Cancellation takes effect at the NEXT STEP BOUNDARY.** `workflow.cancel` aborts the `AbortSignal` registered for the run's `streamId`, but that signal is checked only at the top of the step loop, before starting the next step — it is deliberately **not** threaded into step execution or the LLM call inside it. The step already running always completes; only then is the run finalized with `status: "cancelled"`. A workflow whose current step is a long model call will **not** stop early. `engine.cancelStream` above goes further for an answer: it also closes the model request in flight.

A `streamId` used with `workflow.cancel` is scoped to the run registry key `clientId + NUL + streamId` (`workflowRegistryKey`, `ipc/workflow-cancel.ts`) rather than the bare id `engine.cancelStream` uses — which is *why* `engine.cancelStream` cannot reach a workflow run even though both draw from the same `StreamRegistry`. A streamId containing a NUL character (U+0000) is rejected with `-32602` at both the `workflow.run` and `workflow.cancel` parse sites, since NUL is the key separator and allowing it would let a crafted streamId forge another client's key.
