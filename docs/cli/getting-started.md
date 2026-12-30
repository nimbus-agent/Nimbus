# Getting started and the demo

Connect the first services, see a first result, or try Nimbus on made-up data. Part of the [Nimbus CLI reference](../cli-reference.md), which lists every command, the flags they share, the exit codes and the environment variables.

## Getting Started

### `nimbus init`

Set Nimbus up: index the git repository in the current directory, if there is one, and ask what you do. Needs no credentials, no API key, and no LLM.

```bash
cd ~/code/your-project
nimbus init
nimbus init --no-sync           # Write the config only; do not start or sync
nimbus init --no-detect         # Skip the offer to reuse existing gh/aws/kubectl/gcloud logins
nimbus init --role product      # Skip the "What do you do?" question
nimbus init --help              # Usage and the exit-code table
```

What it does:

1. Checks whether the current directory is a git repository. Outside one, `init` writes nothing,
   starts the Gateway (unless `--no-sync`), and goes straight to the role step below.
2. **Appends** a `[[filesystem.roots]]` block for it to `nimbus.toml` with `git_aware = true` and `code_index = true`. Appending — never rewriting — is deliberate: it cannot reorder keys, strip comments, or reformat anything you wrote. An existing file is copied to `nimbus.toml.bak` first.
3. Starts the Gateway if it is not already running, then syncs the `filesystem` connector. If one is
   running and has not loaded this folder, asks `Restart the gateway now?` first (see below).
4. On a successful index, offers to reuse any local `gh`/`aws`/`kubectl`/`gcloud` login it finds — the same
   walk as [`nimbus connector detect`](./connector-auth.md#nimbus-connector-detect): interactively in a terminal, or a
   one-line count of what it found on a non-TTY shell (nothing is adopted there). Skip it with
   `--no-detect`; it also never runs under `--no-sync` (no gateway was started), in demo mode, or
   with `CI=true` set.
5. Prints a real `file:line` from your own repository to try with [`nimbus why`](./briefs.md#nimbus-why).
6. On a TTY (both stdin and stdout), after step 4, asks `Run the tour now?` (default yes) and runs
   [`nimbus wow`](#nimbus-wow) in-process, sharing the same terminal and streams. The offer is made
   only when step 5 actually found a `file:line` target — a repository the index has nothing to
   show for gets the `nimbus wow` next-step line only, since `nimbus wow`'s own tour reads the
   same substrate step 5 just read and would otherwise open by telling you to run `nimbus init`
   again. It is also skipped with `CI=true` set, the same guard step 4 uses, since a CI runner that
   allocates a TTY would otherwise hang on the prompt. Any failure of the tour — a "no" is not
   one — prints a one-line hint, ``Run `nimbus wow` any time for a guided tour of what was just
   indexed.``, and never changes `init`'s own exit code. On a non-TTY shell, after a "no" answer,
   or when the offer is skipped, nothing extra is printed here: the closing `Try it:` / `Next:`
   block (step 5) already ends with `nimbus wow` on its own last line. `--no-sync` never offers
   it — no gateway was started, so there is nothing to tour. Output order on a TTY run that says
   yes: the `Try it:` block (step 5, with its `file:line`) prints before the offer, so that line
   sits above the tour's own output rather than scrolling past it.

**What do you do?** Once the Gateway is up — after a successful index inside a repository, or
after starting it outside one — an interactive terminal (not `CI=true`) is asked one question. The
choices come from the Gateway: one per bundled role pack (`Product`, `DevOps`, `SecOps`, `Developer`, `FinOps`), then
`Engineering`, `Design` and `Something else`; `--role <value>` answers it up front with a pack role
tag (`product`, `devops`, `sre`, `secops`, `security`, `developer`, `finops`), a pack id (`pm`, `devops`, `secops`, `developer`, `finops`) or `engineering` / `design` / `other`.

- **A pack** (for example Product): `init` runs [`nimbus pack install`](./briefs.md#nimbus-pack) for it, with
  its usual approval at this terminal, then lists the pack's suggested connectors (`connected`, or
  the `nimbus connector auth <id>` command) and offers to connect each one that signs in through
  the browser. When the pack shows `decisions`, it ends with `nimbus decisions`. Declining the
  approval is not a failure: `init` continues with the general suggestions. The login-adoption
  offer (step 4) is skipped, since those are developer tools. On a non-interactive shell a pack
  `--role` prints `Next: nimbus pack install <id>` and installs nothing.
- **Engineering**: today's flow, unchanged — step 4's adoption offer and step 6's tour offer.
  Outside a repository it says to run `nimbus init` inside one to index code.
- **Design / Something else** (and a cancelled question): the general connector suggestions, no
  pack.

Inside a repository, a non-interactive shell with no `--role` is never asked anything and behaves
exactly as before; outside one it gets the general connector suggestions. The tour offer keeps its
rule for every answer, and outside a repository it is not offered at all. A `--role` value no pack
matches is reported after the repository step (which already succeeded) and exits `1`.

Re-running is safe and idempotent — a root that is already configured reports `Already configured` and is not duplicated.

Exit codes:

| Code | Meaning |
| --- | --- |
| `0` | The repository was indexed (a concrete `nimbus why` target may or may not have been found — if the index had nothing to suggest yet, `init` says so and prints the generic next step), or there is no git repository here and there was nothing to index. |
| `1` | A usage error: `--role` with no value, a malformed value, or a value no pack and no fixed role matches. |
| `2` | The Gateway never became ready, so **nothing was indexed**. The failure names what happened, inlines the tail of the gateway log, and tells you what to run next. |
| `3` | The Gateway is reachable but this repository was still not indexed — the `filesystem` sync failed, or a Gateway that is already running was not restarted, so it cannot see the new root. |

A failed guided tour cannot turn a successful `init`'s exit `0` into anything else — the tour offer runs entirely after the exit code for indexing has already been decided.

Two behaviours worth knowing:

- **If a Gateway is already running**, it cannot see a root that was just added: filesystem roots are read once at startup. In a terminal `nimbus init` asks `Restart the gateway now?` (yes preselected), restarts it and carries on with indexing. When an approval is waiting or a task is running it says so first, and no is preselected; connector syncs and briefs are not counted, because they only read and run again. It does not ask, and exits `3` with what to do instead, when:
  - there is no terminal, or `CI=true` is set: run `nimbus stop && nimbus start`, then `nimbus init`;
  - the Nimbus desktop app is connected, because the app starts the Gateway again by itself: quit the app from its tray menu and open it again;
  - this command could not start the Gateway again (its vault key comes from systemd, or the `[vault]` table cannot be read);
  - the running Gateway does not answer: it is left as it is, and no second one is started. Try again, or run `nimbus stop && nimbus start`.

  Answering no also exits `3`, and the next `nimbus init` asks again. So does a restart that the Gateway refuses because an approved infrastructure change runs (see [`nimbus stop`](./gateway.md#nimbus-stop)): nothing is restarted.
- **The config edit is the durable half of the work** and survives every failure above — a second `nimbus init` after fixing the Gateway will not duplicate it. What does *not* survive is the pretence that the command succeeded: a run that indexed nothing exits non-zero and never prints a next step it cannot back up.

`NIMBUS_CONFIG_DIR` overrides the config directory this command writes to (the Gateway honours the same variable). It moves the config directory only — never the data directory.

`NIMBUS_GATEWAY_SOCKET` overrides the IPC socket/pipe path and is honoured by **both** the CLI and the Gateway. It is deliberately a separate variable from `NIMBUS_CONFIG_DIR`: one variable moving both would let a test-isolation mistake silently reroute live IPC. Note it does **not** move the data directory either, so a Gateway started with it still reads and writes the real index.

---

### `nimbus wow`

A guided tour of **whatever index the gateway it talks to holds** — `nimbus wow` has no seed path of its own. On your real install that is your own indexed data; under the global `--demo` flag (`nimbus --demo wow`) it is the synthetic Acme org `nimbus demo` seeds, and the tour's own `command` strings render as `nimbus --demo …` in that case. Up to six deterministic, per-kind selectors (`oncall` / `why` / `owners` / `standup` / `decisions` / `glossary`) each ask "is there something in this index worth showing, and with what arguments?" against whichever substrate is live, run the winning ones through the same agent CLI commands you would type yourself, then close on a locality panel: which listeners are open right now, what the index holds, and how much left the machine while the tour ran.

```bash
nimbus wow
nimbus wow --steps 5
nimbus wow --no-proof
nimbus wow --json
```

**Options:**

| Flag | Description |
|---|---|
| `--steps <n>` | How many of the offerable steps to run, `1`–`6`. **Refused, never clamped**, outside that range (exit `2`) — both here and in the gateway's own `tour.plan` handler, so a client-side bypass would only be caught a round-trip later. Default `3`. |
| `--no-proof` | Skip the closing locality panel (and the `egress.proveWindow` call it would have made). The tour's step headers still count correctly without it — `[1/3]` rather than `[1/4]`, since the panel no longer occupies a slot. |
| `--json` | Emit `{ plan, locality }` — the raw `tour.plan` and `locality.report` results — instead of running anything. **No tour step runs and no proof call is made** in this mode; it is a plan-and-panel-data dump, not a dry run of the human output. |

Any other flag is refused (exit `2`), same as an out-of-range `--steps`.

**What "worth showing" means, per step:** `oncall` needs an indexed incident; `why` needs an indexed symbol under a configured `[[filesystem.roots]]` path; `owners` needs at least one indexed directory with at least one indexed file beneath it — it PREFERS a non-root directory over the configured root itself, falling back to the root only when no non-root candidate has any files under it; `standup` needs activity attributed to you (via `resolveSelfPerson`, below) in the last 24 hours; `decisions` needs an extracted decision in the last 90 days; `glossary` needs a consolidated term. A kind with nothing to show is skipped, never padded with an empty brief — the tour prints `Not shown: <kind> (<reason>)` for each, and any offerable step beyond `--steps` is listed under `Also try:` with its exact command. A kind whose agent is hidden — by your role packs' `[agents] visible` or your own `[agents] hide` — is not run at all and shows as `Not shown: <kind> (hidden by your role packs)` or `(hidden in your config)`; hiding is presentation only, so the agent itself still runs from its own command.

**An empty plan is not an error.** If none of the six kinds has anything to offer — the most common reason being a fresh gateway with nothing indexed yet — `nimbus wow` prints a pointer to [`nimbus init`](#nimbus-init) and exits `0`. No locality panel, no proof call: there is nothing yet to be honest about.

**Exit codes:** `0` when every step that ran succeeded (or the plan was empty, `--help`/`-h` was given, or `--json` was used). `1` when any step failed, **or** when the closing `egress.proveWindow` call itself fails — either way, the locality panel (unless `--no-proof`) and the skip/more lists still print first, since a failed step or a failed proof call must never hide the tour's own disclosures. A failed proof call does not discard the locality report already in hand: the panel still prints in full, with `proof unavailable — the egress.proveWindow call failed: <message>` under the outbound-activity heading — a distinct fact from the chain-unverifiable "indeterminate" line `formatProveResult` renders when the call itself succeeds, never routed through it and never carrying a count. `2` on a bad argument (`--steps` outside `1`–`6`, a missing `--steps` value, or an unrecognised flag) — refused before any gateway call.

The panel itself opens with its own rule-line header (the same shape a step's own header renders, minus the `$ command` line beneath it), so on the default 3-step tour the panel reads `── [4/4] Where your data is`.

**`nimbus wow` diverges from `nimbus prove` / `nimbus egress` on a degraded ledger.** When the
`egress.proveWindow` call itself succeeds but reports the chain unverifiable or the count
indeterminate, `formatProveResult` renders the same `indeterminate — cannot prove zero egress: …`
line under the panel's outbound-activity heading either way — but `nimbus wow` does **not** look at
`verify.ok` / `completeness.indeterminate` when deciding its own exit code, so it still exits `0` in
that state as long as every tour step ran. `nimbus prove` and `nimbus egress` both exit `1` in the
identical state (`window.verify.ok === false || window.completeness.indeterminate`). A script that
must gate on ledger health should use `nimbus egress verify`, not `nimbus wow`'s exit code.

**The proof line is a time window, not attribution.** The window is exactly `{since: plan.t0, until: locality.t1}` — `t0` is the gateway's own clock when `tour.plan` ran, `t1` is its clock when `locality.report` ran, and both are gateway-side values, never `Date.now()` computed in the CLI. It answers "how much left this machine, gateway-wide, while the tour was running" — **not** "how much this tour's own three commands sent." A concurrent sync, a background fleet run, or another client's `nimbus ask` during the same window would show up on the same line, and the panel does not (and cannot) separate them out. `nimbus prove --sign`, `nimbus egress` and `nimbus egress verify` — named at the foot of the panel — are how to inspect the same window (or a different one) in full.

**IPC:** `tour.plan(params: { steps?: 1..6, root?: string })` and `locality.report(params: {})`. `nimbus wow` never sends `root`; the VS Code extension sends its open folder to tour that folder (see `docs/architecture.md`). Both are **local-only**: the `tour` and `locality` namespaces are `FORBIDDEN_OVER_LAN` (I5) and neither method is in the Tauri `ALLOWED_METHODS` (I7). Read-only, no HITL, no new egress class — the panel's own proof line is produced by the existing `egress.proveWindow` method, not a new one.

**Three residuals of the locality panel, stated rather than hidden:**

- **A socket opened by a gateway-SPAWNED CHILD PROCESS is not in the registry.** Today that is
  Chromium's DevTools debugging port (`--remote-debugging-port=0`) during a live `nimbus computer`
  browser session — a default-off capability, open only while that session is live, bound to
  loopback. The panel lists the gateway process's own listeners only, which is why its heading
  reads "Listeners the gateway has open right now:" rather than an unqualified "Listeners".
- **`oauth_callback` is transient.** It is registered only for the lifetime of an in-flight OAuth authorization (`auth/pkce.ts`) and unregistered the moment that flow ends, so it will essentially never appear on a `nimbus wow` panel — its absence means no OAuth flow was in progress at that instant, not that the mechanism is broken.
- **Only the Windows named-pipe `ipc` probe reads the server's real state** (`netServer.listening`, live on every call), so an unrequested fault there is reflected immediately. Every other probe — the POSIX `ipc` socket included — reflects registration bookkeeping rather than a liveness check: `http`, `metrics` and `oauth_callback` each return a fixed object for as long as they stay registered; `lan` and `mdns` read only their own `this.instance` / `this.bonjour` field, which nothing but that listener's own deliberate `stop()` clears. In every one of these cases, a listener reports open until its stop path unregisters it — a fault that closes the underlying socket without going through `stop()` is invisible to the panel on all of them.

**Identity for the `standup` step is resolved exactly as [`nimbus standup`](./daily.md#nimbus-standup) resolves it** — `[user] me_person_id`, then `git config user.email`; **never** the OS username tier `resolveSelfPerson` also supports, since `nimbus standup` itself never reaches it in production. `nimbus wow` and `nimbus standup` cannot disagree about who "me" is.

---

## Demo Sandbox

### `nimbus demo`

```bash
nimbus demo                # recreate the demo root, seed it, tour three briefs and the locality panel
nimbus demo --no-tour      # recreate and seed only — skip the tour
nimbus demo stop
nimbus demo reset
```

Seeds a synthetic "Acme" org — people, issues, commits, pull requests, reviews, CI runs,
deployments, incidents, and chat messages, all with timestamps offset from "now" so the data always
looks current — into the isolated demo root (`--demo` / `NIMBUS_DEMO=1`; see `--demo` under
[Global Flags](../cli-reference.md#global-flags) and invariant **I41**), restarts the demo gateway and fires a page — `demo.firePage`, an IPC method only a demo-rooted gateway claims — that runs the SAME on-call push path a real install uses (see [`nimbus oncall pushed`](./on-call.md#nimbus-oncall-pushed)); the page's brief is the tour's first step. A demo-rooted gateway never raises an OS notification (invariant I41 — it would land on your real desktop), so the brief surfaces through `nimbus oncall pushed` and the `oncall.briefPushed` event (`nimbus tail --filter oncall`). It then tours three built-in agent briefs against it and closes on
the locality panel. It never touches your real config, data, or vault, and the demo gateway makes
no outbound call of any kind, at boot or afterward (see below).

What plain `nimbus demo` does, in order:

1. Stops any running demo gateway and **recreates the demo root from scratch**. The seeder never
   truncates an already-seeded index — `demo.seed` refuses with `ERR_DEMO_ALREADY_SEEDED` on a
   non-empty one — so re-seeding means removing and rebuilding the whole root, every time, even if
   it already held data.
2. Starts the demo gateway and seeds it once over the CLI-only, LAN-forbidden `demo.seed` IPC
   method, writing the corpus through the same production write APIs a real connector sync would
   use (`upsertIndexedItem`, `insertPerson`, `upsertBlameLines`, `annotateDeployment`, plus the
   ownership/glossary/decisions extraction passes) — never hand-crafted rows. The seeded workspace is
   also made a real git repository whose history matches the corpus, and two older incident stories
   are assembled so `nimbus --demo incident debt` has symbols to list (with no git installed it says
   the workspace is not a repository instead).
3. Restarts the demo gateway, so every config-time read (`me`, filesystem roots, the DORA service
   bindings) sees the `nimbus.toml` the seeder just wrote — a live gateway does not re-read those at
   runtime.
4. Unless `--no-tour` is given, tours three agent briefs in order — through the same shared
   `runTour` [`nimbus wow`](#nimbus-wow) uses — each preceded by a `── [n/4] <title>` header naming
   the exact command, printed verbatim before it runs: `nimbus --demo oncall pushed`
   (the brief the gateway itself pushed when the demo fired its page, below), `nimbus --demo why src/retry/backoff.ts:42`,
   `nimbus --demo owners src/retry`. A backticked command named inside a brief — a `## Gaps`
   remediation such as `nimbus owners --refresh` — is printed as `nimbus --demo owners --refresh`,
   so pasting it reaches the demo gateway, never your real install; one the demo refuses (e.g.
   `nimbus --demo connector sync …`) is refused there with `ERR_DEMO_FORBIDDEN`. The same rewrite
   applies to every agent brief a `--demo` command prints, and only to the printed Markdown:
   `--json` findings are the gateway's bytes, unchanged, and a command written without backticks is
   not recognised.
5. Unless `--no-tour` is given, closes on the `── [4/4] Where your data is` locality panel — the
   **same panel** [`nimbus wow`](#nimbus-wow) prints: which listeners are open right now, what the
   index holds, and a proof line over the exact window `{since: t0, until: t1}`, both gateway-clock
   values — `t0` stamped the moment seeding finished, `t1` stamped when the panel itself ran — so the
   window spans the post-seed restart in step 3. Every egress class reads zero on a demo gateway
   because it is inert (I41, above): nothing here is a claim about a normal install.
6. Prints a closing list of four more commands that work without an LLM: `nimbus --demo standup`,
   `nimbus --demo expert payments`, `nimbus --demo decisions`,
   `nimbus --demo stats deployment-frequency --service payment-service`.

A step that fails, or a failed `egress.proveWindow` call behind the panel, exits `1` — but only
**after** the panel (step 5) and the closing list (step 6) have both printed, the same rule
[`nimbus wow`](#nimbus-wow) follows: a failure must never hide the honesty panel or the closing
suggestions behind it.

`nimbus demo stop` stops the demo gateway without touching the seeded data — for walking away
without losing anything (plain `nimbus demo` re-seeds from scratch on its next run regardless).
`nimbus demo reset` stops it and deletes the whole demo root; nothing else on disk is touched.
All three signal the recorded demo gateway only after its IPC socket answers. A pid that is alive
but whose socket does not is never signalled, and what happens next depends on when its state file
was written. If it predates the machine's last boot (the state file outlived a reboot, so the pid
may now be some other program), the stale file is removed and the command proceeds as if no demo
gateway were running. If it was written since the last boot, the demo gateway is most likely hung:
the command stops before deleting or starting anything and exits `1` with `A demo gateway (pid N)
is running but not answering; end that process, then rerun nimbus demo.` Each takes exactly its
own arguments — `nimbus demo`, `nimbus demo --no-tour`, `nimbus demo stop`, `nimbus demo reset` —
and anything else (e.g. `nimbus demo --no-tour stop`) is refused with the usage line before
anything is stopped or deleted. If seeding fails, `nimbus demo` stops the demo gateway it just
started before reporting the seed error.

**Banner.** Every `--demo` command prints one line to stderr, never stdout, so piped output stays
clean:

| State | Line |
|---|---|
| Seeded, fresh | `DEMO — synthetic "Acme" org, not your data · seeded <age> · nimbus demo reset to remove` |
| Seeded, stale (older than 24h) | `DEMO — synthetic "Acme" org · seeded <age> (stale — briefs may be empty) · run nimbus demo to re-seed` |
| Not seeded yet | `DEMO — not seeded yet · run nimbus demo` |

**Refused in the demo.** A demo-rooted gateway serves only three `connector.*` reads
(`connector.listStatus`, `connector.status`, `connector.healthHistory`) and refuses every other
`connector.*` method, plus `vault.set`, `vault.delete`, `data.import`, and `extension.install`, with
`ERR_DEMO_FORBIDDEN` (JSON-RPC code `-32000`) — none of these may be allowed to bring real
credentials or real data into a root that is supposed to hold only the synthetic org.
`nimbus --demo init` refuses outright, before touching the gateway or `nimbus.toml`, for the same
reason: its onboarding would otherwise call a refused command and overwrite the seeder's config.
`nimbus --demo doctor --fix-keyring` (with or without `--dry-run`) refuses too: the fixer acts on the
host OS keyring, which the demo never uses — its vault is in memory — so run it without `--demo` to
repair the real keyring. Rationale: invariant **I41** (`SECURITY-INVARIANTS.md`).

**No outbound call.** A demo gateway's sync scheduler is constructed but never started and registers
no syncable — `forceSync` refuses with `ERR_SYNC_DISABLED`, and `tick`/`pump` (like `start` and
`register`) return without doing anything, all keyed on a `syncDisabled` constructor option, not on
whether `start()` was ever called, so a caller that bypassed the IPC refusal above still could not
run a sync. The updater startup check, telemetry flush, embedding-runtime model download,
and extension auto-update daemon are all skipped at boot. `nimbus demo` makes no real network
request.

**`nimbus --demo ask`.** The demo's seeded `nimbus.toml` configures no `[llm]` section, so on the
**seeded** demo `ask` exits `1` and prints, to stderr, the demo gateway's own no-LLM refusal — the
same text the REPL, the TUI and `nimbus --demo prove "<question>"` receive, since the gateway picks
it, not the client:

```text
Nimbus needs an LLM for this command. The demo does not configure one.

Everything in the tour works without one — try:
  nimbus --demo standup
  nimbus --demo expert payments
  nimbus --demo decisions

`ask` works on your real install once an LLM is configured (see nimbus doctor).
```

With no demo gateway running at all — before the first `nimbus demo`, after `nimbus demo stop`, or
right after `nimbus demo reset` — `ask` instead fails with the demo root's not-running message
(`Start with: nimbus --demo start`). Only a demo gateway started with `nimbus --demo start` on an
**unseeded** root reaches the gateway's empty-index check: `ask` then exits `0` and prints the
demo's own empty-index hint to stdout, which points at `nimbus demo` rather than the real install's
`nimbus connector auth …`:

```text
No data indexed yet.

This is the demo root. Seed the synthetic "Acme" org with:
  nimbus demo
```

Every other command in the tour and the closing list renders its brief deterministically, with no
LLM at all — `ask` is the one command in the demo that genuinely needs a model, because it is the
one command everywhere, demo or real install, that genuinely needs one.
