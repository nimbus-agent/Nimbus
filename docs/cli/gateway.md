# The gateway

Start and stop the background process, check its health, serve its HTTP API and keep it up to date. Part of the [Nimbus CLI reference](../cli-reference.md), which lists every command, the flags they share, the exit codes and the environment variables.

## Gateway Lifecycle

### `nimbus start`

Start the Gateway as a background process. The headless Gateway does not register itself to start on login; the desktop app turns on start-at-login (Phase 9 slice 2).

```bash
nimbus start
nimbus start --no-wizard        # Skip first-run onboarding hints
```

The Gateway starts in the background and listens on the platform-native IPC socket. On first start it prints next-step hints (connect a service, run `nimbus doctor`) unless `--no-wizard` is passed or the index already contains items.

The Gateway also writes **structured JSON logs** (Pino) to a daily file under your data directory’s **`logs/`** folder, named `gateway-YYYY-MM-DD.log` (same path the CLI uses when it redirects the child process). This applies whether you start via `nimbus start` or run the gateway binary directly, so logs are available even when nothing is attached to a console. The Gateway deletes its own daily files and those of the CLI (`cli-YYYY-MM-DD.log`) after 30 days.

If the index was written by a newer Nimbus (its `PRAGMA user_version` is above this build's schema), the Gateway refuses to open it and exits, and `nimbus start` exits `1` with the refusal (`ERR_INDEX_SCHEMA_NEWER: the Nimbus index uses schema V…, but this Nimbus supports up to V…`) as its last output line. The index gets no schema, data or journal-mode change; install the newer Nimbus (or a newer one still) to open it.

---

### `nimbus stop`

Stop the running Gateway process.

```bash
nimbus stop
nimbus stop --force             # Stop even while an approved infrastructure change runs
```

`nimbus stop` asks the Gateway to stop. The Gateway then ends its connector processes, closes the index, removes its state file and exits by itself, on Windows too. `Gateway stopped` is printed only once that process is gone: the desktop app and its installer replace the gateway's files next.

**An approved infrastructure change is not cut off.** While one runs, the Gateway refuses to stop and goes on working. `nimbus stop` names the change and the time it started, and exits `3`; run it again when the change is done. The changes are a Terraform apply, destroy or refresh-only apply, a CloudFormation deploy, and a Kubernetes manifest apply, rollout restart, scale or pod delete. `nimbus stop --force` stops all the same: the change gets five seconds to finish by itself and is then ended, which can leave the infrastructure partly changed, so check the result before you run it again.

Nothing else refuses a stop. A sync, a scheduled workflow or another approved write that is still running is waited for, and an approval that is still open is declined. A Gateway that is still there after 10 s (23 s when `--force` ends a change) gets a signal, and so does one that gives no answer within 5 s: it hangs, is still starting, or is older than this command. On Windows the signal ends it at once. On Linux and macOS it asks for the same orderly stop: a Gateway that is waiting for a long sync goes on until that is done and then ends, and one that hangs may stay until you end its process yourself.

Only the pid in `gateway.json` is asked and signalled, and only after checking that it is alive and is a Nimbus gateway: its executable is `nimbus-gateway` (`.exe`), `bun` (a gateway run from source), or the base name of `NIMBUS_GATEWAY_EXECUTABLE` when that is set. It looks the pid up with `tasklist` on Windows, `/proc/<pid>/comm` on Linux and `ps` on macOS. A pid that has exited, or that now belongs to another program (the OS reuses pids after a crash or a reboot), is left alone: `nimbus stop` says so and removes the stale state file. If the lookup itself fails, nothing is signalled and the state file is kept; end the pid yourself if the gateway is still running. A gateway still running 2 s after the signal keeps its state file, and `nimbus stop` says so and exits `1`. In every other case the exit code is `0`.

---

### `nimbus desktop`

Open the installed Nimbus desktop app, or bring its window forward if it is already running.

```bash
nimbus desktop
```

The app is found on disk, never through a shell or `PATH`: first beside this CLI (the desktop bundle ships the CLI next to the app), then at the install locations: `%LOCALAPPDATA%\Programs\Nimbus\nimbus-desktop.exe` on Windows, `/Applications/Nimbus.app` then `~/Applications/Nimbus.app` on macOS (opened with `open`, which brings a running app forward; `open` failing, for example on Gatekeeper's refusal, exits `1`), and `/usr/bin/nimbus-desktop` from the `.deb`/`.rpm` on Linux. Only absolute paths to regular files count, and links to this CLI are resolved first (`~/.local/bin/nimbus` finds the app it points into). The AppImage's own CLI (its copy under `~/.cache/nimbus/desktop-appimage`) starts the AppImage named by `$APPIMAGE`; any other process's `$APPIMAGE` (a terminal or editor that is an AppImage) is ignored. With no desktop app installed it prints where to download one and exits `1`; it never installs anything. The command takes no flags (`--help` prints usage; anything else exits `2`). Added in Phase 9 slice 5c-1.

---

### `nimbus status`

Show Gateway status and connector health.

```bash
nimbus status
nimbus status --verbose         # Per-connector item counts, p95 query latency, health lines
nimbus status --drift           # Include IaC drift hints alongside status
nimbus status --json            # One JSON object; `--verbose` / `--drift` add keys to it
nimbus status --json | jq -r '.version'
```

It also shows the size of the database, how much of it is empty when that is 100 MB or more, and any old database that a restore put aside in the backups folder. Above 2 GB, or with less than 2 GB free on the disk, it names `nimbus db compact` when that would help.

`nimbus status` reads exactly three flags — `--verbose`, `--drift`, and `--json`. Any other dash-argument is silently ignored.

**Folders that add nothing.** `status` names a configured folder when every pass over it found nothing, with the setting that would help (`code_index` is off by default), and names a missing folder as missing. `--json` does not carry this.

**Output includes:** Gateway PID, uptime, active profile, total indexed items, agent limits (`depth=N  tool-calls/session=N`), connector list with health state (`healthy` / `degraded` / `error` / `rate_limited` / `unauthenticated` / `paused` / `not_configured`).

**`--json` shape.** One object; **every key is always present**, using `null` for absent data, so `jq` never has to guard for existence:

| Key | Type | Notes |
|---|---|---|
| `running` | boolean | `true` only when the state file exists **and** `gateway.ping` answered |
| `pid` / `socketPath` / `logPath` | number / string / string, or `null` | Read from the gateway state file |
| `version` | string \| null | Gateway version |
| `uptimeMs` | number \| null | Milliseconds, not the rounded seconds the human view prints |
| `agentLimits` | object \| null | `{ maxAgentDepth, maxToolCallsPerSession }` |
| `embeddingBackfill` | object \| null | `{ done, total }` |
| `drift` | object \| null | `{ lines: string[] }` — populated only with `--drift` |
| `index` / `connectorHealth` | object / array, or `null` | The `diag.snapshot` payload — populated only with `--verbose` |
| `error` | string \| null | Set when the socket **connected** but `gateway.ping` then failed — the JSON form of the human "state exists but IPC failed" line; `running` is `false`. A socket that cannot be connected to at all does not reach this field (see below) |

Two "not running" cases, and they do **not** behave alike:

- **No state file.** `running: false`, `error: null`, every other key `null`, exit `0`. Not an error.
- **A stale state file whose socket has no listener.** The connect throws before the document can be
  built, so **no JSON is emitted at all**: the "Gateway is not running" line (naming the stale pid in `gateway.json`; not the raw `connect ENOENT` /
  `ECONNREFUSED`) goes to stderr and the process exits `1`. This is `--json` obeying
  rule 3 of [the `--json` contract](../cli-reference.md#the---json-contract), and it matches what plain `nimbus status` does with the same stale
  file. `error` is populated only in the narrower case where the connection succeeded and the
  subsequent `gateway.ping` failed — a gateway that is listening but wedged, or one that dies
  mid-call. A script that must distinguish "gone" from "never started" should check the exit code
  first and only parse stdout on `0`.

---

## Diagnostics and Observability

### `nimbus doctor`

Run environment health checks and print actionable remediation steps. Useful as a first step when something isn't working.

```bash
nimbus doctor
```

**Checks performed:**

- Bun minimum version requirement
- Folders: `[warn]` for a configured folder that adds nothing to the index, and for a missing one, which also sets exit `1`
- Linux: the keyring can be reached and written to, or, when `nimbus.toml` names a sealed vault, that its file and key file are there with the right modes
- Disk encryption of the volume that holds the data folder (no admin rights needed; the gateway need not be running): `[ok] Disk encryption: <volume> is encrypted (<mechanism>).`; `[warn] ... is NOT encrypted ...` with how to turn it on; or `[warn] Disk encryption: could not tell for <volume> (<reason>) — <how to check by hand>.` "NOT encrypted" sets exit `1`. "Could not tell" does not change the exit code (since 2026-12-25), and never counts as encrypted. Windows: run as administrator, `doctor` reads `Get-BitLockerVolume` (BitLocker protection On is encrypted; Off and fully decrypted is not; anything else, a suspended protector included, is could-not-tell); otherwise the only source Windows offers is the undocumented drive status File Explorer uses for its padlock, trusted only for "encrypted" (values 1, 3, 5) and never for "not encrypted", so an unencrypted drive reads could-not-tell there and names `manage-bde -status <drive>`. A UNC path is could-not-tell. macOS: `diskutil info` on the data folder's mount (`FileVault: Yes`/`No`). Linux: a `crypt` layer under the data folder's device (`findmnt`, `lsblk -s`) is encrypted (LUKS / dm-crypt); none is not encrypted; ZFS, eCryptfs and bcachefs (which can encrypt by themselves) and a source that is not a local `/dev` device (overlay, tmpfs, a network share) are could-not-tell. Per-directory fscrypt on ext4 or f2fs is not detected and reads as not encrypted. A data folder not created yet is measured at its nearest existing parent
- Gateway IPC reachable
- Configuration file validates
- Index total item count (warns if zero — suggests connecting a service)
- Morning briefing: silent when `[briefing]` and `[briefing.deadlines]` are both off; `[warn]` when it is enabled but a section has no connected source, or the last scheduled briefing failed; `[info]` when notifications will not show; `[ok]` with the next fire otherwise
- On-call push: when `[oncall.push] enabled = true`, warns if your identity is unresolved (no incident could ever be selected); otherwise reports it enabled
- Notifications: `[ok]` with the backend and `content` mode when OS notifications work; `[info]` when they are off by your choice (`[notifications] enabled = false`, `NIMBUS_NOTIFICATIONS=off`, a demo gateway) or the availability probe has not finished; `[warn]` with the reason when they should work and do not (an invalid `[notifications]` section, an unavailable backend, a platform with none). Silent against a gateway too old to serve `notifications.status`. See [`nimbus notifications`](#nimbus-notifications)
- Extensions: `[warn]` naming installed extensions that have no run approval or an approval for older code (`nimbus extension approve <id>`); silent when there are none, when the gateway reports the extension runtime off, or on a gateway that predates run approvals. A gateway from before this release does not report whether the runtime is on, so with `[extensions] runtime = false` it can still warn. An extension that had model access is named again with `add --model to keep model access`. Separately, doctor gives one `[warn] Extensions: <id> needs <connector> — run: <fix>` line for each connector an installed extension requires that is not connected or never synced; these appear whether or not the extension runtime is on, and only a not-connected one makes doctor exit non-zero (a never-synced one is a warning, not unmet)
- Extension network findings: one `[warn] Extensions: <id> <version>: ...` line per installed extension with a finding, counts only (exit `1`). On Linux: `... <n> undeclared name(s) looked up and refused (run nimbus extension audit <id>)`. On Windows and macOS: `... <n> address(es) not matched to a declared host (run nimbus extension audit <id>)`; no host is named there. A finding is only the following. Linux: a lookup the wrapper refused whose name is not a declared host (a declared host refused because the wildcard pool was full or it had no allowed address is not one). Windows and macOS: an `unmatched` address. A host used, or not seen, is never a finding. Silent against a gateway without `extension.audit`. Advisory only: nothing is blocked, revoked, re-scored or changed in a grant, and there is no setting to turn it off. The daily notification is described under [`nimbus extension audit`](./extensions.md#nimbus-extension-audit-id---json)
- Orphaned dependencies: `[warn] Extensions: <id> was installed only as a dependency and nothing needs it now; remove it with: nimbus extension remove <id>`, one per package, and doctor exits non-zero. Nothing is removed for you; silent against a gateway that does not flag `orphaned`
- Extension registries: `[warn]` naming installed extensions whose source registry is no longer configured (they keep running but get no updates; `nimbus registry add` it again, or remove them), and one `[warn]` per registry whose signed index was generated more than 30 days ago (`nimbus registry refresh <name>`; an index never expires, so a registry that stops publishing can hold back updates). Silent when no registry is configured and no installed extension came from one, and on a gateway too old to serve `registry.list`
- Role packs: `[info]` naming installed packs whose bundled copy differs from the installed one (`pm 1.0.0 -> 1.1.0`, or `version unknown`, or `a different build`), with the hint `nimbus pack install <id>`; never changes the exit code, and silent when none has an update or the gateway cannot answer `pack.list`
- Connector migration: `[warn]` for a built-in connector that moved to an extension and is waiting for your answer (`nimbus connector migrate accept <id>`, or `decline <id>`), and for one whose migration failed, with the reason (`nimbus connector migrate retry`); a quiet `[info]` (no effect on the exit code) for one you declined, naming `nimbus connector migrate retry` as the way to change your mind. Silent with no migrations and on a gateway too old to serve `migration.list`. See [`nimbus connector migrate`](./connectors.md#nimbus-connector-migrate-list--accept-id--decline-id--retry)
- Per-connector health table
- Vault (macOS): `[fail] Vault: <n> saved secret(s) cannot be read by this Nimbus build (a different build stored them).` (exit `1`, as a `[fail] <connector>: unauthenticated` line), then indented lines naming the fix: `Sign in again: nimbus connector auth <id>, ...`, `Re-enter: nimbus vault set <key>, ...`, `Deleted, and replaced when next needed: <labels>` and `Reinstall: nimbus extension install <id> (extensions from <publisherId>)`; each line prints only when it has entries, and key names only, never values. Gateway keys that were deleted and have nothing for you to re-enter print nothing on their own (each feature makes a new key when it is next needed; the policy key on the same start). `nimbus vault set <key>` clears the block, but a connector stays `unauthenticated` until `nimbus connector auth <id>`. A gateway that does not send the field prints nothing extra. See [the macOS install page](../install-macos-unsigned.md#nimbus-cannot-read-a-saved-secret-after-an-upgrade)
- Vector search: whether `sqlite-vec` actually loaded on the gateway's connection, and if not, why. On macOS a passing line also names the full SQLite library it loaded through (`using full SQLite at <path>`), since that can be the bundled copy, `NIMBUS_SQLITE_PATH` or a Homebrew install

**Exit codes:** `0` = all healthy, `1` = warnings, `2` = hard failures.

> **Exit code 2 when `sqlite-vec` is not loaded.** The vector-search check reports `[fail]`, not
> `[warn]`, because semantic search, hybrid ranking and session-memory recall are all off when it
> fires — the same severity the sibling `Embeddings: unavailable` line already carries. On macOS
> Bun links Apple's system SQLite, which has extension loading compiled out, so this needs a full
> SQLite build to be present at all; **released macOS builds now ship one** beside the binaries, so
> a normal install is unaffected. It remains reachable on a **dev checkout** on a machine with
> neither that bundled library nor a Homebrew one (`brew install sqlite`, or `NIMBUS_SQLITE_PATH`),
> where `nimbus doctor` exits `2`. Keyword search is unaffected either way. A gateway too old to
> report the field leaves the line out entirely and the exit code unchanged.

#### `nimbus doctor --fix-keyring`

**Linux only** (issue #1168). Creates and unlocks a fresh default Secret Service keyring
collection on a headless Linux box where none exists yet — the `no-collection` Vault state
`nimbus doctor` reports when a Secret Service provider (e.g. `gnome-keyring`) is running over
D-Bus but has never created a default collection. It runs the whole sequence (create the
`~/.local/share/keyrings` directory at `0700`, unlock `gnome-keyring-daemon` inside a fresh D-Bus
session, poll for ownership of `org.freedesktop.secrets` to close a D-Bus name-ownership race,
re-assert `0600` on the keyring files it writes) inside one ephemeral `dbus-run-session`, then
verifies the result with a live `secret-tool` store + lookup + clear round-trip.

```bash
nimbus doctor --fix-keyring
nimbus doctor --fix-keyring --dry-run
```

- `--dry-run` prints the same plan without writing anything or spawning `dbus-run-session`.
- On macOS and Windows this is a no-op (`[ok]`, exit `0`) — those platforms use their native
  credential stores (Keychain / DPAPI) and never reach the Secret Service probe.
- **It refuses to run if any keyring material already exists** — an exact `login.keyring`, any
  other `*.keyring` file, or a `default`-alias pointer already present under
  `~/.local/share/keyrings` — to avoid destroying stored credentials. Back up and remove the
  existing keyring yourself first if you intend to reset it.
- It does not apply to every failing Vault state: `not-installed` (missing `secret-tool` and
  friends) and `locked` (a keyring already exists, just locked) are not fixed by this command —
  `nimbus doctor`'s own output names the right remedy for those states. For a machine with no
  desktop session it is this command, run in the shell you start Nimbus from and again after a
  reboot:

  ```bash
  DBUS_SESSION_BUS_ADDRESS="$(dbus-daemon --session --fork --print-address)" && export DBUS_SESSION_BUS_ADDRESS && printf '\n' | gnome-keyring-daemon --unlock --components=secrets && sleep 1
  ```

**Exit codes:** `0` = fixed (or not applicable / dry run), `2` = refused (missing binaries,
pre-existing keyring material, or verification failed).

---

### `nimbus notifications`

Check and test OS notifications (toasts): the notification the gateway raises when a sync keeps failing, a connector loses authentication, a watcher fires, an on-call brief is pushed, or a HITL approval is waiting for you.

```bash
nimbus notifications status
nimbus notifications test
nimbus notifications status --json
```

| Subcommand | What it does |
|---|---|
| `status` | Prints the backend (`windows-toast`, `macos-osascript`, `linux-libnotify`, or `none`), whether notifications are enabled and why not, the `content` mode, whether the backend is available (it waits for the gateway's availability probe), and how many notifications the rate limit has dropped since the gateway started. |
| `test` | Raises ONE fixed-text notification ("Nimbus test notification") through the same service every other notification uses — the rate limit and `content = "title_only"` apply to it too. An undelivered test prints `Test notification NOT delivered: <reason>`; it is an answer, not a gateway error. |

| Flag | Description |
|---|---|
| `--json` | Print the validated result as JSON. `status`: `{ backend, enabled, content, available, reason?, disabledBy?, rateLimitedTotal, delivers }`, where `available` is `null` while unknown (probe pending, or never run because notifications are off) and `disabledBy` is one of `config`, `env`, `demo`, `config_error`. `test`: `{ delivered: true, status }` or `{ delivered: false, reason, status }`. |

**Exit codes:** `0` on success; `1` when `test` did not deliver, on a usage error, when the gateway is not running, or on a malformed gateway response.

**How it is delivered, per OS.** Windows: Windows PowerShell 5.1 and the WinRT toast API, under the app id `NimbusAgent.Nimbus` (registered for the current user on first use); if you turn Nimbus off in Windows Settings → Notifications, `status` names that as the reason. macOS: `osascript`, so notifications are shown as coming from **Script Editor**, and macOS may require you to allow Script Editor's notifications once (System Settings → Notifications) — `osascript` reports success either way, so on macOS `delivered: true` means the notification was handed to the OS, not that it was displayed. Linux: `notify-send`, or `gdbus` when that is missing; both need a desktop session bus and a running notification server, so a headless gateway reports unavailable.

**Configuration** (`nimbus.toml`):

```toml
[notifications]
enabled = true     # default; false turns every OS notification off
content = "full"   # default; "title_only" replaces every body with "Open Nimbus for details"
```

`content = "full"` shows the producer's body, which can name indexed items (a watcher's body carries a fired item's title) — and notifications are visible on a lock screen and, on some desktops, kept in the OS notification history. Use `"title_only"` to keep indexed text off both. Any other `content` value is refused: the gateway logs the error and runs with notifications **off** until it is fixed, rather than falling back to `full`. `NIMBUS_NOTIFICATIONS=off` (also `0`/`false`) turns them off whatever the file says; no environment value turns them on.

**Behaviour you will notice.** At most 5 notifications per rolling minute; past that they are dropped and counted, and one "Nimbus: N more notifications" summary follows once the minute has room. While a HITL approval is pending (that notification is never dropped by the limit), a notification titled "Nimbus is waiting for your approval" names only the kind of action (an action type such as `slack.message.post`, or e.g. "code execution") — never the prompt, the arguments or the payload; there is no approve-from-notification. A sync failure, an authentication loss, a watcher fire and an on-call push are persisted before their notification, so nothing is lost if one is not shown. A pending approval is the exception: it is held in memory only while the request is open, and does not survive a gateway restart. A `--demo` gateway never raises one.

**Reach.** `notifications.status` / `notifications.test` are CLI-only: not reachable over the LAN, the local HTTP API, MCP or ChatOps, and not on the Tauri allowlist. Nothing leaves the machine — a notification goes to the local OS only, so it appends no egress-ledger row.

**Verification, stated.** Delivered live on Windows 11. The macOS and Linux backends are covered by unit tests (and, on macOS CI, a test that runs the real `osascript` with the exact argument shape), not yet by a notification seen on real macOS or Linux hardware.

### `nimbus diag`

Capture a full diagnostic snapshot — index metrics, connector health, query latency percentiles, recent errors, system info. Safe to share with support.

```bash
nimbus diag
nimbus diag --json
```

**Output includes:** Gateway version, platform, uptime, active profile, SQLite size, item counts by service, FTS5 coverage, embedding coverage, p50/p95/p99 query latency, connector health summary, recent sync errors.

---

### `nimbus diag slow-queries`

List the slowest queries recorded in the latency ring buffer.

```bash
nimbus diag slow-queries
nimbus diag slow-queries --limit 20
nimbus diag slow-queries --since 1h
nimbus diag slow-queries --json
```

---

### `nimbus serve`

Start a read-only local HTTP API on `localhost`. Off by default. Useful for scripts, CI pipelines, and the `@nimbus-dev/client` library.

```bash
nimbus serve
nimbus serve --port 7474        # Default port: 7474
```

**Endpoints:**

The raw-row reads — `/v1/items`, `/v1/items/:id`, `/v1/people`, `/v1/people/:id`, `/v1/audit` — require a labelled client token with the `data` scope (since 2026-10-19; they were public before). Mint one with `nimbus clip pair --label <name> --scopes data` and confirm the pairing code, or add the scope to an existing token with `nimbus clip scopes <label> --set <scopes>,data`, then send `Authorization: Bearer <token>`. A missing or unknown token gets `401`, a token without `data` gets `403`. Every route also refuses a `Host` header that does not name loopback (invariant `I45`).

| Endpoint | Description |
|---|---|
| `GET /v1/audit` | Recent audit log entries (`data` scope) |
| `GET /v1/connectors` | List connectors and health states |
| `GET /v1/health` | Gateway health summary |
| `GET /v1/items` | List indexed items (supports `service`, `type`, `since` (`7d`), `sinceMs`, `untilMs`, `limit` query params; one that cannot be read is a `400` naming it; `data` scope) |
| `GET /v1/incidents?url=<alert page URL>` | The assembled incident record behind an alert page: the URL goes through the same resolver ladder as `/v1/items/resolve`; `404` with `reason` when nothing is indexed, the item is not an incident trigger (`not_a_trigger`) or has no assembled record yet (`not_assembled`), `409` with `candidates` when the URL is ambiguous (`incidents` scope, not `data`) |
| `GET /v1/items/:id` | Get a single item by ID (`data` scope) |
| `GET /v1/metrics/dora` | DORA metrics for a service (supports `service`, `since` query params) |
| `GET /v1/metrics/stats` | One DORA-family or related operational metric as a bucketed time series, over the same service config as `/v1/metrics/dora` at a different resolution (`service`, `metric`, `window_ms`, `bucket_ms`; all positive, at most 400 buckets). Its metric set is **wider** than that route's: the same four DORA metrics plus `pr-merges` and `incidents-opened`. Buckets are disjoint, so a line between points is meaningful; an unknown service is **refused** (a 400 naming the configured ids), as it is for `/v1/metrics/dora` and `/v1/preflight/deploy` |
| `GET /v1/openapi.json` | Machine-readable OpenAPI 3.1 schema for this API |
| `GET /v1/people` | List people graph entries (`data` scope) |
| `GET /v1/people/:id` | Get a single person record (`data` scope) |
| `GET /v1/preflight/deploy` | Pre-deploy check: active P1 incidents, failing CI, merge conflicts |
| `POST /v1/prereview` | A READ over POST, body `{ "url": "<PR URL>" }`: the same deterministic pre-review `nimbus pre-review` prints, as `{ markdown, brief }`; a miss answers `404` (`not_indexed`), `409` (`ambiguous`), `422` (`not_a_pr`) or `400` (`unresolvable_url`). Needs the `prereview` scope, which no token gains without the owner granting it, because the brief quotes your own past review text. Not on the write allowlist |

**Write endpoints** — the complete `WRITE_ROUTE_ALLOWLIST` (invariant `I13`); every write not on this list is rejected:

| Endpoint | Description |
|---|---|
| `POST /v1/deployments` | Record a deployment annotation (bearer `http_api.deployment_token`) |
| `POST /scim/v2/Users`, `PATCH /scim/v2/Users/{id}`, `DELETE /scim/v2/Users/{id}` | SCIM v2 provisioning (bearer `identity.scim.bearer`) |
| `PUT /v1/admin/policy` | Admin-console org-policy write (admin bearer; signed with the Vault-only anchor key) |
| `POST /v1/messaging/teams/events` | ChatOps Teams inbound (Bot Framework JWT validated in-route; acked `200` before the activity is processed, redeliveries deduped on the activity id) |
| `POST /v1/clips`, `POST /v1/clips/pair/confirm` | Web-clipper ingest and pairing confirm (invariant `I30`) |
| `POST /v1/briefs`, `POST /v1/briefs/{id}/sources`, `POST /v1/briefs/{id}/run`, `POST /v1/briefs/{id}/save` | Research-brief create / feed source / synthesize / save (labeled clipper token) |
| `POST /v1/agents/{agent}` | Run a built-in agent and return its brief (labeled clipper token, `agents` scope) |
| `POST /v1/items/fetch` | Targeted single-item fetch from a configured connector (labeled clipper token, `fetch` scope) |
| `POST /v1/clips/pdf` | Clip a PDF by URL: the gateway downloads it, extracts its text in a sandboxed child and stores it as a web clip (labeled clipper token, `pdf` scope; 6 requests/min per token, refused addresses included; invariant `I65`) |

All read endpoints are `localhost`-only and use `SQLITE_OPEN_READONLY`. Every write route carries bearer (or in-route) authentication, a per-route body cap, per-token rate limiting (60 req/min by default; `POST /v1/clips` tightens to 20), and audit-on-rejection. There is no authentication required for read endpoints because the socket is owner-only at the OS level.

---

## Admin Console

Local-only helpers for the admin read-surface (Phase 6 Slice 4). The read-surface bearer is the Vault credential `http_api.deployment_token` — the same bearer that protects the `I13` HTTP write surface. The CLI talks to the gateway IPC-only and never holds the Vault, so `console` and `token` print a resolver command rather than echoing the secret; both are local-only (no gateway round-trip).

### `nimbus admin status`

Show the admin read-surface status as JSON. This is the default subcommand (`nimbus admin` with no argument runs `status`).

```bash
nimbus admin status
```

Accepts `--json`. Pass it in scripts: the next major version prints text without it.

---

### `nimbus admin console`

Print the admin console URL with the bearer carried in the URL **fragment** (never the query string, so it is not sent to servers or written to access logs). Resolve the bearer with `nimbus vault get http_api.deployment_token` and open the printed URL in a browser. The page itself needs no bearer (it is a constant file shipped with the gateway); every piece of data it shows does, and without one the page asks for it. The port is the `NIMBUS_HTTP_PORT` the gateway was started with: when it is not set in this terminal the command says so and prints a placeholder.

```bash
nimbus admin console
# Admin console: http://127.0.0.1:<NIMBUS_HTTP_PORT>/admin#token=$(nimbus vault get http_api.deployment_token)
```

---

### `nimbus admin token`

Print the Vault key name (`http_api.deployment_token`) that holds the read-surface bearer, with the command to print its value.

```bash
nimbus admin token
```

---

## Updates

### `nimbus update`

Check for a Nimbus software update, and install it where the CLI can.

**Installed with `install.sh` or `install.ps1`** (the CLI runs from `~/.local/bin`, or `%LOCALAPPDATA%\Programs\Nimbus\bin` without the MSI's registry marker; Phase 9 slice 7b): `nimbus update` updates through the release's own install script. In order:

1. Resolve the latest stable release from `https://github.com/nimbus-agent/Nimbus/releases/latest`; if it is not newer, print "Nimbus is up to date." and stop.
2. Prompt, unless `--yes`.
3. Download that release's `SHA256SUMS`, `SHA256SUMS.sig` and `install.sh` / `install.ps1`, each capped at 1 MiB and 30 s.
4. Verify `SHA256SUMS.sig`: an Ed25519 signature by the updater key over that tag and `SHA256SUMS`, so another release's checksums cannot be replayed. Then require the script to match exactly one `SHA256SUMS` line.
5. Stop a running gateway and wait up to 20 s for it to exit. One that refuses, because an approved infrastructure change runs (see [`nimbus stop`](#nimbus-stop)), ends the update with nothing installed. Only a pid that is the gateway counts: a stale `gateway.json` whose pid now belongs to another process is ignored, and a pid whose image cannot be read stops the update before anything is stopped.
6. Run the script with `--from-release <version> --yes --checksums-file <the verified SHA256SUMS>` (Windows: Windows PowerShell 5.1, `-FromRelease … -Yes -ChecksumsFile …`), so it checks the archive against the same verified file and fetches no other copy.
7. Start the gateway again with the new binary, if it was running.

Any verification failure runs nothing and exits `1`; a script failure exits with the script's code; a failed restart is reported, not hidden. A release published before this change has no `SHA256SUMS.sig`, and the command then says to re-run the install script by hand. `NIMBUS_UPDATER_DISABLE=1` turns this off too.

**Any other direct copy** (an AppImage, a raw binary, an archive kept in its own directory): the gateway's apply path still refuses with `ERR_UPDATER_INSTALL_UNSUPPORTED` before downloading anything, prints what to do for that copy, and exits `1`; nothing is downloaded, installed or audited. Use `nimbus update --check` to see whether a newer release exists. A Homebrew or Scoop copy is updated through its package manager (see **Installed with Homebrew or Scoop** below); for every other package manager `nimbus update` prints the upgrade command instead. On the `desktop` channel (an install made by the Nimbus desktop app, recognized by `NIMBUS_DISTRIBUTION_CHANNEL=desktop` or the `nimbus-channel` marker file the app bundles: on Windows beside its binaries, on macOS in `Contents/Resources`, on Linux through `NIMBUS_SIDECAR_DIR`, which the `.deb`/`.rpm` wrappers and the AppImage's `--cli` set; the `.deb` and `.rpm` markers say `apt` and `yum`, so those installs print the package manager's upgrade command instead) it updates the whole desktop package through the app (see **In a desktop install** below). On Windows the `msi` channel marker (`NIMBUS_DISTRIBUTION_CHANNEL=msi`) is honoured only while the MSI's own registry marker also exists: `HKCU\Software\Nimbus`, DWORD `installed` equal to `1`. The gateway makes that decision (the CLI defers `msi` to it, so the two cannot disagree when their environments differ): with both present it builds no updater and `updater.*` refuses with `ERR_UPDATER_NOT_CONFIGURED: <the MSI upgrade hint>`; a stale marker with no registry value no longer redirects an `install.ps1` install, and `install.ps1` removes it from the User environment. Every `ERR_UPDATER_NOT_CONFIGURED` now names its reason: `[updater] enabled = false`, a package-manager channel (that channel's upgrade hint), or no self-update build for this platform.

```bash
nimbus update --check               # Print current vs. latest version; exit 1 if update available, 0 if current
nimbus update                       # install.sh/install.ps1 install: check, prompt, run the verified release script
                                    # Homebrew, Scoop: check, prompt, then run the package manager's own command
                                    # desktop install: check, prompt, then the app updates itself, the gateway and this command
nimbus update --yes                 # Same, without the prompt (any other direct copy: refused, exit 1)
```

**Options:**

| Flag | Description |
|---|---|
| `--check` | Check-only mode — no download, no install |
| `--yes` | Skip the "Apply update?" confirmation |

**Security:** Once an installer exists, the downloaded binary's SHA-256 hash is computed and verified against the Ed25519-signed manifest before it is invoked, and a tampered binary is rejected. Each apply attempt that gets past the installer check writes BLAKE3-chained `audit_log` rows (`system.update.start` / `verified` / `installed` / `failed`, `hitl_status = not_required`, the manifest URL with any `user:password@` stripped); a failure to write the `start` row aborts the apply before any download, so `nimbus audit verify` covers every install attempt.

**Status:** `updater.getStatus` also carries `lastCheck` (`latestVersion`, `updateAvailable`, `notes`, `checkedAt`) from the most recent SUCCESSFUL check — including the gateway's startup check — so a client that connects later can show it without re-fetching. (The desktop app does not read it: since Phase 9 slice 4a it updates itself, gateway and CLI included, and its Settings → Updates panel uses the app's own updater.) A failed check keeps the previous `lastCheck` and reports the failure in `lastError`.

**Installed with Homebrew or Scoop:** these need no administrator password, so `nimbus update` runs their own command. It prints both versions, asks (`--yes` skips the question), stops a running gateway, and starts it again afterwards, also when the package manager failed.

- **Homebrew:** `brew update`, then `brew upgrade nimbus`, in this terminal. It exits with Homebrew's code; `1` when Homebrew does not have the new version yet.
- **Scoop** updates nothing while a program of the app runs, this command included. So the command hands over and ends: `scoop update`, `scoop update nimbus` and the gateway's start then run in the same window, below the prompt, and the last line is `nimbus update is done.` Exit code `0` therefore means handed over, not updated. Another running `nimbus`, such as `nimbus tui` or an editor's MCP server, makes Scoop skip the update; it says so. Without a terminal, or with a vault that asks for a passphrase, nothing is stopped and the commands to type are printed.
- `--check`: `1` a newer release exists, `0` not, `2` the release could not be read.
- `NIMBUS_UPDATER_DISABLE=1`, or a layout where the package manager is not where it belongs, prints the command instead of running it.

**In a desktop install** (the command that came with the Nimbus desktop app): the app, the gateway and this command are one package, so `nimbus update` updates all three. It prints both versions and asks; after a yes it hands the job to the app, which it starts in the tray when it is closed. The app checks the release's signature, downloads, stops the gateway, installs and starts again, exactly as **Install and restart** in Settings → Updates does, and only the version you agreed to. No gateway has to be running.

- The terminal shows the download. On macOS and Linux it waits for the result. On Windows this command is one of the files being replaced, so it ends when the installer starts. Run `nimbus` again only after the app is back in the tray: a `nimbus` that starts while its file is being replaced makes the installer stop and ask whether to retry (choose Retry). `nimbus --version` then shows the result.
- Exit codes: `0` updated (Windows: installer started), up to date, or you said no; `1` failed, with the app's reason, or the app did not answer; `130` after Ctrl+C. Ctrl+C before the app took the request cancels it; later it only ends the waiting. With `--check`: `1` a newer release exists, `0` not, `2` the release could not be read.
- The app stays open in the tray afterwards, also when it was closed before.
- `NIMBUS_*` variables, `NODE_OPTIONS` and `BUN_OPTIONS` of the terminal are not passed on to an app this command starts. One you set for your whole account applies again at the app's next normal start.
- Linux needs a desktop session: over SSH the command says so and starts nothing. A copy that does not update itself (a development build, macOS outside the Applications folders) is refused with the reason.
- An AppImage works the same way through its `--cli`. A `.deb`/`.rpm` desktop install is the package manager's: `nimbus update` prints the apt or dnf command instead.

**Environment overrides:** `NIMBUS_UPDATER_URL` overrides the gateway updater's manifest URL; the desktop app always checks its own configured endpoint. `NIMBUS_UPDATER_DISABLE=1` disables the gateway updater's checks (only the value `1` counts; `true` is ignored). It does not reach the desktop app, which checks its own release manifest, including for `nimbus update` in a desktop install.

---

## Telemetry

Telemetry is **opt-in** and **aggregate-only**. No content, query text, file names, or credentials are ever included. Disabled by default.

### `nimbus telemetry show`

Show the current telemetry configuration and a preview of the next payload.

```bash
nimbus telemetry show
```

**Payload preview includes:** `connector_error_rate`, `sync_duration_p50_ms`, `connector_health_transitions`, `extension_installs_by_id`, `cold_start_ms`, query latency percentiles, agent invocation latency p50/p95 (`nimbus ask` and `agents.*` briefs; durations only, `0` until one has run since the gateway started). All values are aggregate counters — no content.

---

### `nimbus telemetry disable`

Disable telemetry and clear any queued payloads.

```bash
nimbus telemetry disable
```

To re-enable: `nimbus config set telemetry.enabled true`
