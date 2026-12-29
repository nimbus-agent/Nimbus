# Configuration and profiles

Read and change settings, the settings file with all its tables, and separate profiles. Part of the [Nimbus CLI reference](../cli-reference.md), which lists every command, the flags they share, the exit codes and the environment variables.

## The first run, and where the files are

The first time the Gateway starts it creates an empty SQLite index in the data directory. `nimbus init` or `nimbus config set` creates `nimbus.toml` in the config directory:

| Platform | Config (`nimbus.toml`) | Data (`nimbus.db`, `backups/`, `snapshots/`, `logs/`) |
|---|---|---|
| Windows | `%APPDATA%\Nimbus\nimbus.toml` | `%LOCALAPPDATA%\Nimbus\data` |
| macOS | `~/Library/Application Support/Nimbus/nimbus.toml` | `~/Library/Application Support/Nimbus` |
| Linux | `~/.config/nimbus/nimbus.toml` | `~/.local/share/nimbus` |

`NIMBUS_CONFIG_DIR` moves the config directory only — it deliberately does not move the data directory, and there is no data-directory override (on Linux the data root follows `XDG_DATA_HOME`), except `NIMBUS_DEMO=1` / `nimbus --demo`, which moves config, data and logs into the isolated demo subtree `<data dir>/demo` rather than repointing the real ones (except an explicitly exported `NIMBUS_GATEWAY_LOG_PATH` on a direct gateway launch — see invariant I41's Bounds), and additionally uses a separate IPC endpoint and an in-memory (never-persisted) vault instead of the OS credential store (invariant I41). Most TOML keys also have a corresponding `NIMBUS_`-prefixed env var override that wins over the file (e.g. `NIMBUS_TELEMETRY_ENABLED`, `NIMBUS_ASK_MAX_STEPS`) — see [`cli-reference.md`](../cli-reference.md#environment-variables).

`nimbus ask` needs an LLM; indexing, `nimbus why` and the deterministic briefs do not. A remote model belongs to the `[llm.remote.<vendor>]` table it is configured in — the vendor is never guessed from the model id's prefix — and may be written bare (`claude-sonnet-4-6`) or vendor-qualified (`anthropic/claude-sonnet-4-6`). Local model ids are passed to Ollama or llama.cpp through `[llm].local_model`.

```bash
# Cloud — one vendor at a time, opted into explicitly. A key alone does nothing:
# no environment variable can enable a vendor you did not name in nimbus.toml.
nimbus vault set anthropic.api_key   # prompts for the value; never on the command line
nimbus config edit                   # add the block below, then restart the Gateway
#   [llm.remote.anthropic]
#   enabled = true
#   model   = "claude-sonnet-4-6"

# OR fully local (no network calls; requires Ollama running)
ollama pull llama3.1
nimbus config set llm.local_model llama3.1
nimbus config set llm.prefer_local true
```

See [`cli/configuration.md`](#configuration-file) for the full `nimbus.toml` schema.

## Configuration

### `nimbus config get <key>`

Read a single configuration value.

```bash
nimbus config get telemetry.enabled
nimbus config get llm.local_model
nimbus config get --effective llm.local_model   # value after all layers (needs a running gateway)
```

`get`, `set`, `list` and `edit` target the **active profile's** file (`nimbus.<profile>.toml`, or `nimbus.toml` on the default profile). `set` creates the profile file if it is missing. A profile file inherits from `nimbus.toml` and overrides only the keys it sets; `--effective` shows the merged value.

Switching profile takes effect on the next gateway restart: the gateway pins its profile at boot, and `nimbus doctor` and `nimbus config explain` say when the marker and the running profile differ.

There is no TOML key for sync cadence — per-connector intervals are set with `nimbus connector set-interval <service> <duration>`, which writes to the index, not to `nimbus.toml`.

---

### `nimbus config set <key> <value>`

Set a configuration value. Changes take effect on the next Gateway restart for Gateway-owned keys; CLI-only keys take effect immediately.

```bash
nimbus config set telemetry.enabled false
nimbus config set llm.local_model       llama3.1
nimbus config set llm.prefer_local      true
```

When no setting has that name, the value is still written, the exit code is `0`, and a line on stderr says so, with the nearest known name when there is one:

```text
Written, but [llm] has no setting "local_modle"; did you mean "local_model"?
```

A yes/no setting takes `true` or `false`. Anything else (`nimbus config set llm.enforce_air_gap yes`) is refused with exit code `1` and nothing is written, because the Gateway would pass over it and keep the default.

The check uses the CLI's own list of settings, so it needs no running Gateway.

Cloud vendors are **not** configured this way — they need a whole `[llm.remote.<vendor>]` table plus a Vault key, so use `nimbus config edit` and `nimbus vault set`. See [Configuration File](#configuration-file) below.

---

### `nimbus config list`

Print the config file path, then a per-key line for whichever of the three env-overridable keys (`telemetry.enabled`, `telemetry.endpoint`, `telemetry.flush_interval_seconds`) currently has a value, followed by the raw body of the active profile's file (`nimbus.<profile>.toml`, or `nimbus.toml` on the default profile). A key is listed as `env` when its environment variable is set to a non-empty value, otherwise as `file` when it is present in that file — and is **omitted entirely** when it is neither. There is no `default` source and no line for an unset key. Every other key appears only in the raw dump; there is no per-key documentation column.

```bash
nimbus config list
nimbus config list --json
nimbus config list --json | jq -r '.keys[] | select(.source == "env") | .envVar'
```

**`--json` shape.** One object:

| Key | Type | Notes |
|---|---|---|
| `path` | string | Resolved path of the active profile's file (`nimbus.toml` on the default profile) |
| `exists` | boolean | Whether that file is present |
| `keys` | array | `{ key, value, source: "file" \| "env", envVar: string \| null }` — `envVar` is the overriding variable, `null` for file-sourced keys |
| `raw` | string \| null | That file's body verbatim (not the merged config — use `--effective`); `null` when the file is missing |

The prose "other `NIMBUS_*` overrides" legend the human view prints is static documentation, not data, and has no JSON counterpart.

---

`nimbus config list --effective [--json]` prints the merged configuration across every layer instead of the raw file (needs a running gateway).

---

### `nimbus config explain <path> [--json]`

Show which layer supplied a config value (`code default`, `nimbus.toml`, `nimbus.<profile>.toml`, or an env override) and the value each layer held. Needs a running gateway (`config.explain`, CLI-only).

```bash
nimbus config explain llm.local_model
```

The notes list `pack "<id>" skipped: <reason>` for each pack layer the gateway skipped, and `packs for profile "<p>" not applied: <reason>` when the profile's pack list could not be read. Reasons never contain an absolute path. These notes appear only when an installed pack layer is skipped or the pack list is unreadable.

`nimbus doctor` reports the same state from `diag.snapshot`: `[warn] pack "<id>" skipped: <reason>` per skipped pack and `[warn] packs not applied: <reason>` for an unreadable pack list (each exits `1`), and `[info] packs active: <ids>` when any pack layer is applied (exit `0`). An older gateway that does not send these fields prints nothing extra.

---

### `nimbus config validate`

Check each existing user layer (`nimbus.toml` and the active profile's file). Exits `0` on success, `1` on error. A file that cannot be read is an error.

A table or key that nothing reads is a warning, not an error, and does not change the exit code. It may be a misspelling, or come from a newer Nimbus. Each warning names the file, the table and the key, never a value, with the nearest known name when there is one:

```text
warning: nimbus.toml: [llm] has no setting "local_modle"; did you mean "local_model"?
warning: nimbus.toml: there is no section [lm]; did you mean [llm]?
warning: nimbus.toml: [llm] enforce_air_gap takes true or false; what stands there is not read
```

A line that starts with `[` and is not a section header is reported too, because the lines under it are not read. At most 20 warnings are shown, then a count of the rest. `nimbus doctor` prints the same warnings as `[warn] Config:` lines; they do not change its exit code. Pack and team files are not checked, and of the wrong values only one in a yes/no setting is reported.

`schema_version` and `profile_name` above the first table get no warning: Nimbus writes them itself.

```bash
nimbus config validate
```

---

### `nimbus config edit`

Open the active profile's config file (`nimbus.toml` on the default profile) in `$EDITOR`.

```bash
nimbus config edit
```

---

### Configuration File

`nimbus.toml` lives in the platform config directory:

| Platform | Path |
|---|---|
| Windows | `%APPDATA%\Nimbus\nimbus.toml` |
| macOS | `~/Library/Application Support/Nimbus/nimbus.toml` |
| Linux | `~/.config/nimbus/nimbus.toml` |

Key sections:

```toml
[llm]
# Local-LLM routing.
prefer_local       = true
local_model        = "llama3.1" # The default. Any pulled Ollama model name; `nimbus ask` needs one of at least min_reasoning_params
# With no local_model set, llama3.2 (the default until 2026-12-23) stays available as a second choice
# for small tasks such as summaries, when it is pulled.
# min_reasoning_params = 7          # billions of parameters; a smaller local model is not used to answer questions
# llama.cpp HTTP base URL; not the filesystem path to the llama-server binary.
# llamacpp_server_path = "http://127.0.0.1:8080"
# enforce_air_gap   = false
# max_agent_depth   = 3              # 1–10; NIMBUS_MAX_AGENT_DEPTH wins when set and valid
# max_tool_calls_per_session = 20    # 1–200; NIMBUS_MAX_TOOL_CALLS_PER_SESSION wins when set and valid

[embedding]
enabled = true
provider = "local"              # local | openai
# model = "all-MiniLM-L6-v2"
# pause_on_battery = true       # default TRUE — see the note below

[telemetry]
enabled = false
endpoint = "https://telemetry.nimbus-agent.dev/v1/ingest"

# [[filesystem.roots]]           # one block for each folder to index
# path = "/home/user/projects"

[updater]
# enabled = true
# url = "https://..."          # default: the update manifest of the latest GitHub release
# check_on_startup = true       # one request to GitHub releases on each gateway start

[lan]
# enabled = false
# port = 7475

[automation]
# graph_conditions = true

[connectors.discord]
# history_days = 90             # 1 to 3650, or "all"; how far back Discord messages are read
```

`[connectors.discord] history_days` is read when the gateway starts. Raising it reads the older messages that were skipped; lowering it deletes nothing. The newest 50 messages of each channel are always read. Any other value means 90, and `nimbus config explain connectors.discord.history_days` says so.

#### `[embedding] pause_on_battery` — what it does to a laptop

**Default `true`, and as of 2026-09-07 it changes behaviour.** When the host reports `power =
"battery"`, embedding **backfill** pauses — not aborts — and re-probes every 30 s, resuming the
moment the machine is back on mains. Set it to `false` to backfill regardless of power.

Three things worth knowing before you go looking for a bug:

- **Only `battery` pauses.** `unknown` — a desktop, a VM, a host whose backend cannot answer —
  proceeds. The promise the key makes is "do not drain my battery", not "do not embed unless you
  can prove I am plugged in"; treating an unmeasurable host as discharging would switch semantic
  search off on every machine that has no battery at all.
- **It pauses, it does not abandon.** A paused backfill is still waiting, so it picks up where it
  left off. Nothing re-triggers backfill after boot, which is why an early return would have meant
  "stopped until the next gateway restart".
- **This is backfill only.** Newly synced items still embed; what waits is the catch-up pass over
  the existing index. If semantic search on a laptop suddenly stops improving, this key — plus
  `nimbus fleet status`' `host power` line, which reads the same probe — is the first place to
  look.

Historical note, because it affects how you read older configs: the key parsed and defaulted to
`true` from the day it was added and **nothing read it** until the overnight-fleet work gave it a
consumer. On a build before that, setting it had no effect whatsoever.

#### Cloud vendors — `[llm.remote.<vendor>]`

Four vendors are supported: `anthropic`, `openai`, `gemini`, `xai`. Each is its own table, and each is **off by default**.

```toml
[llm.remote.anthropic]
enabled = true                    # REQUIRED. Never inferred from the presence of a key.
model   = "claude-sonnet-4-6"     # REQUIRED. An empty model drops the route (warn-logged by name).
# base_url = "https://api.anthropic.com"   # optional; for a proxy
```

The API key is **never** read from the environment or from this file. Store it in the Vault:

| Vendor | Vault key |
|---|---|
| `anthropic` | `anthropic.api_key` |
| `openai` | `openai.api_key` — deliberately the SAME key the embedding runtime uses |
| `gemini` | `gemini.api_key` |
| `xai` | `xai.api_key` |

```bash
nimbus vault set gemini.api_key      # prompts for the value; never on the command line
```

Both halves are required and they are independent: a key with no `enabled = true` registers no route, and `enabled = true` with no key registers a route that reports `no (no api key)` in `nimbus llm status`. Each enabled vendor becomes one route named `<vendor>/<model>`, which is the name `[llm].route_priority` and `nimbus llm status` use.

**Model ids are the vendor's, and vendors retire them.** Check the vendor's current list rather than copying an id from a document — a retired id fails with a 404 that names the replacement. As of 2026-08-28, for example, `gemini-2.5-pro` and `gemini-2.5-flash` still appear in Google's `GET /v1beta/models` listing but return `404 NOT_FOUND … no longer available to new users` on `generateContent` for a key issued after their retirement; `gemini-flash-lite-latest` and `gemini-3.5-flash` answer normally.

**Environment variable overrides:** Most TOML keys have a corresponding `NIMBUS_`-prefixed env var that wins over the file — `NIMBUS_TELEMETRY_ENABLED`, `NIMBUS_ASK_MAX_STEPS`, and so on. **No vendor credential or vendor selection is env-overridable**, by design: a capability must not turn itself on because a credential happens to exist in the environment. See the [Environment Variables](../cli-reference.md#environment-variables) table for the full list.

---

## Profiles

Named configuration profiles let you maintain separate settings (e.g. `work` vs `personal`). A profile changes settings and role packs only: **all profiles share the same credentials, index, watchers, workflows and audit log**, so a profile does not keep work and personal data apart. For that, use a separate user account on the computer (on Windows, with Nimbus running in one of them at a time).

### `nimbus profile create <name>`

Copies `nimbus.toml` to `nimbus.<name>.toml` (or seeds a minimal file when there is no `nimbus.toml`). The name must match `[a-z0-9_-]{1,32}`, case-insensitively (`Work` is valid); any other name is refused, because the gateway would refuse it at boot.

A profile file overrides only the keys it sets and inherits the rest from `nimbus.toml`. A copied profile sets every key it copied, so it pins each of them: later edits to those keys in `nimbus.toml` do not reach it. A profile file containing only the keys you want to change inherits everything else.

```bash
nimbus profile create work
nimbus profile create personal
```

---

### `nimbus profile list`

```bash
nimbus profile list
```

---

### `nimbus profile switch <name>`

Switch the active profile by writing the `.nimbus-profile` marker; `default` removes it (the base `nimbus.toml`). When a Gateway is running, the command also tells it (`profile.switch`), so the desktop app hears of the switch and restarts its own Gateway with the profile; a Gateway started with `nimbus start` takes it on the next restart (`nimbus stop && nimbus start`). If the running Gateway cannot be told, the switch stays on disk and the command says so. `NIMBUS_PROFILE`, when set, wins over the marker. The name must match `[a-z0-9_-]{1,32}`, case-insensitively.

```bash
nimbus profile switch work
nimbus profile switch personal
```

---

### `nimbus profile delete <name> --yes`

Delete a profile's settings file. Credentials and indexed data stay, because every profile uses them; `nimbus connector remove` would remove them for all profiles. Requires the `--yes` flag for confirmation (same pattern as other destructive operations).

```bash
nimbus profile delete personal --yes
```

## Tone and personal preferences

**Configuration — `[persona]`, read from the profile-resolved TOML (see below):**

| Key | Default | Meaning |
|---|---|---|
| `tone` | `"neutral"` | `"neutral"` — a strict no-op, contributes nothing to the prompt. `"terse"` — short sentences, no preamble; says everything it would otherwise say, in fewer words. `"formal"` — complete sentences, precise wording, no contractions. `"casual"` — contractions fine, plain words over jargon. `"verbose"` — spells out reasoning and the connections between findings. An unrecognised value keeps `"neutral"` and logs a one-time warning naming the key, the rejected value, and the fallback. |
| `voice` | `"neutral"` | `"neutral"` — a strict no-op. `"opinionated"` — states a recommendation where the evidence supports one, rather than laying out options neutrally. `"collective"` — first-person plural ("we should…") rather than an outside observer's voice. Same unrecognised-value fallback as `tone`. |

`[persona]` is read from the **profile-resolved** TOML and resolved fresh on every query — editing it changes the very next response, no restart required. Profile resolution means: the active profile's `nimbus.<profile>.toml` overrides only the keys it sets, and every other key comes from `nimbus.toml`. Switching *which* profile is active (`nimbus profile switch`) still requires a Gateway restart, same as every other profile-scoped setting, because the active profile is fixed for the life of the Gateway process.

Applies to **three** surfaces: `nimbus ask`, every built-in agent brief, and — because a `@nimbus <question>` mention runs through the same `runAsk` pipeline — **ChatOps replies in Slack/Teams**. That third one is worth stating plainly: an `opinionated` or `collective` voice configured for your own machine will be visible to everyone in the channel the bot answers in. It carries no new content and no new egress — only tone — and it is the owner's own configured voice on the owner's own ChatOps integration, which is why it is not scoped out: doing so would make ChatOps replies the one surface that ignores your persona. It composes with `--devil` (persona directive outermost, `--devil`'s directive innermost, closest to the question). Every `tone` and `voice` value governs register and stance, never what gets said — no persona directive may tell the model to omit content. A `terse` persona can still raise the rate at which a brief falls back to its deterministic rendering, because the honesty contract that protects every brief discards a rewrite that drops a required disclosure rather than risk losing it — that is the contract working, not a bug, and the resolved persona rides the `briefReady` notification's `synthesis` field alongside the discard reason, so a `contract_violation` under `tone = "terse"` is self-explanatory.

**Configuration, `[personalization]` (your explicit preferences, never inferred; the owner's own file, not pack-settable).** Read fresh on every turn (no restart), through the same profile-resolved reader.

| Key | Default | Meaning |
|---|---|---|
| `tone` | `"neutral"` | One of `neutral`, `terse`, `formal`, `casual`, `verbose`. When not `neutral` it replaces `[persona] tone` for `nimbus ask`. |
| `verbosity` | `"default"` | `default` adds nothing; `brief` asks for a compact answer; `detailed` asks for the supporting detail and reasoning. |
| `tool_order` | `[]` | Tool names offered to the model first, in this order, when the turn offers them. Never adds a tool. |
| `hide_tools` | `[]` | Tool names never offered to the model (a base tool such as `oncall_now`, a connector write as `<service>__<tool_id>`, a generated, user-MCP or computer-use tool by the name the model sees). Hiding only removes: it never offers a tool the safety checks would not, and hiding beats ordering. |

Tone and verbosity are fixed values: the sentence the model reads is Nimbus's own, never your text. A bad value or a name outside `[A-Za-z0-9_-]{1,64}` is ignored with a warning; a name the turn does not offer is warned once and has no effect. `nimbus config explain` (whole file or `personalization`) prints the active tone, verbosity, order, hidden tools and every warning.

**Not supported:** `tool_caution` (HITL escalation levels) and `confidence_threshold` (how often the agent admits uncertainty) are not configuration keys. Both were rejected, not deferred — a knob that loosens what triggers the HITL consent gate, or one that lets the agent suppress an uncertainty admission, is prohibited on the same grounds as the consent gate itself.
