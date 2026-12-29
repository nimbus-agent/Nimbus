# Running code and using the computer

Code in a sandbox, and sessions in which a model works in a browser or a terminal while you approve. Part of the [Nimbus CLI reference](../cli-reference.md), which lists every command, the flags they share, the exit codes and the environment variables.

## Sandboxed Code Execution

### `nimbus exec`

Run code inside the platform sandbox, behind an approval prompt showing the
exact body that will execute. Invariant **I33**.

**Off by default.** Add to `nimbus.toml`:

```toml
[code_execution]
enabled           = true       # DEFAULT false
max_wall_clock_ms = 30000
max_output_bytes  = 1048576
allowed_runtimes  = ["bun"]
```

With `enabled = false` the gate refuses *before* prompting, so a fresh install
has no arbitrary-code-execution path and the capability cannot be discovered by
triggering a prompt.

```bash
nimbus exec --code 'console.log(1 + 1)'
nimbus exec --file ./script.ts --allow-fs-write ./out --timeout 5000
```

| Flag | Meaning |
| --- | --- |
| `--code <src>` | Inline source. Mutually exclusive with `--file`; one is required. |
| `--file <path>` | Script to run. Read **once**, before the prompt — the approved bytes are the executed bytes. |
| `--runtime <id>` | Registry id. Only `bun` ships today; `--file` otherwise maps by extension (`.ts`/`.js`/`.mjs`) and **rejects** an unrecognised one rather than guessing. |
| `--allow-fs-read <path>` | Repeatable. Resolved to absolute against **your** cwd before it is sent. |
| `--allow-fs-write <path>` | Repeatable. Same resolution. |
| `--timeout <ms>` | Wall-clock budget, capped by `max_wall_clock_ms`. |

**There is no `--allow-net`, and no network is grantable.** That includes
loopback — a script cannot reach the Gateway's own IPC socket or HTTP API. A
request that asks for network is rejected, not silently downgraded.

**Approved by a person only.** `nimbus exec` has no `--yes`, and
`NIMBUS_SCRIPT_CONSENT_SOURCE` / `--script-consent-source` are ignored: the
prompt is answered at a terminal. With no interactive terminal (stdin **and**
stdout) it prints `nimbus exec needs an interactive terminal for owner approval`,
exits `2` and sends nothing to the gateway, so no prompt is raised that nobody
can see. A prompt that is shown and never answered times out after 120 seconds
(the one bound every owner prompt shares) and is recorded as `no_answer`, not as
a denial.

Only the Nimbus command line and desktop app are sent this prompt, and only they
can answer it. An editor, an assistant or another program that asks the gateway
for a run can neither see the prompt nor approve it. This is about honest
programs: one that claims to be the command line is believed. The desktop app
does not show the prompt yet, so you answer at the terminal. While `nimbus exec`
waits, it shows every such prompt, also one that another local program raised:
read the code each time.

**Exit codes.** A script's own exit code passes through unchanged. Control
outcomes:

| Code | Meaning |
| --- | --- |
| *n* | The script exited with *n*. |
| `1` | You denied the approval or cancelled the prompt (stderr: `execution denied`), or the prompt timed out unanswered (stderr: `no answer (the prompt timed out)`). The audit row says `denied_by_owner` or `no_answer`. |
| `2` | Refused before consent: no interactive terminal, a usage error, disabled by config or org policy, unknown runtime, relative grant path, missing file, body over the size cap. |
| `124` | Killed: wall-clock exceeded. |
| `125` | Killed: output cap exceeded. |

**The distinction is not absolute, and this document will not pretend it is.** A
script is free to `exit 1` or `exit 2` itself, and nothing in the exit code can
separate that from a denial or a refusal. **stderr carries the unambiguous
reason** in every control case, and is what a script should read when it needs
certainty. (Before this change a denial was `126` and a refusal `127`, the
shell's "not executable" and "not found".)

**The LLM cannot invoke this.** `nimbus exec` is owner-only in this release, so
no indexed content can cause code to run. That bound is what makes a single
human approval a sufficient boundary.

**Org lockoff.** A signed `nimbus.policy.toml` can disable it fleet-wide:

```toml
[policy.capabilities.ai_v2]
code_execution = false
```

Only `false` carries meaning — `= true` is a no-op, because policy may tighten
the local posture and never loosen it.

---

## Computer-Use Sessions (browser and terminal lanes)

### `nimbus computer`

Open a HITL-gated computer-use session — a sandboxed **browser** or a sandboxed
**terminal** — and watch its action log, answering the two consent-prompt kinds
inline. Invariant **I35**, static rule **D26**, schema **V57**.

**Off by default, and empty even when on.** Add to `nimbus.toml`:

```toml
[computer_use]
enabled                 = true       # DEFAULT false
allowed_lanes           = ["browser", "terminal"] # DEFAULT [] — a second, deliberate lock
max_actions             = 50
max_wall_clock_ms       = 300000
snapshot_max_bytes      = 262144
snapshot_retention_days = 7
```

`enabled = true` alone grants no lane — `allowed_lanes` must name one too, so
turning the capability on does not silently turn every lane on with it. With
either left at its default the gate refuses *before* prompting.

```bash
nimbus computer browser --origin https://github.com --script-origin https://api.github.com
nimbus computer terminal --cwd ./my-project
nimbus computer sessions
nimbus computer close <session-id>
```

| Subcommand | Meaning |
| --- | --- |
| `browser --origin <o>...` | Open a browser-lane session. Repeatable `--origin` builds the navigate allowlist (at least one required); repeatable `--script-origin` builds the SEPARATE allowlist for script-initiated `fetch`/XHR/`WebSocket` requests (default empty). `--max-actions <n>` / `--timeout <seconds>` clamp the session's action and wall-clock budgets. Every origin is canonicalised client-side and REFUSED — never widened — if it carries a path, query, fragment, userinfo, or a trailing-dot hostname. |
| `terminal --cwd <dir>` | Open a terminal-lane session: a sandboxed shell in `<dir>`, which is resolved client-side and is the shell's ONLY filesystem grant. `--shell <id>` names a registry shell (`sh` on POSIX, `cmd` on Windows) — an id, never an argv; omit it for the platform default. `--max-actions <n>` / `--timeout <seconds>` clamp the budgets. |
| `sessions` | List known sessions: id, lane, open/closed, actions used, close reason. Prints `No computer-use sessions.` when there are none. |
| `close <session-id>` | End a session early. |

**`nimbus computer browser` is a passive listener, not a driver.** It opens the
session, answers `computer.envelopeRequest` (the up-front session approval —
lane, the **full** origin lists, the action budget, the wall-clock budget,
never elided or summarised) and `computer.actionRequest` (one per
`actuating` action — a clearly labelled **gateway-observed fact** alongside
the model's own **untrusted claim** about its intent), and then watches the
session's action count until it closes. It does not drive any action itself,
and that is by design rather than a gap: `computer.act` is driven from inside
the gateway by the model-callable browser tools, which exist only while a
session is live.

**Let the model drive it: `nimbus ask --computer <session-id> "<task>"`** (owner
rulings OR-MCU-1/2). Open the session here first, copy the id it prints, and run
the ask in another terminal. Every prompt for the session, the envelope and each
actuating action, comes to THIS terminal (the one that opened it) and to no
other, and only an answer from here counts: an answer from another connection,
or one that says it is automated (or says nothing), is not accepted. Nimbus
takes the CLI's word that a person answered; it cannot prove it. The ask terminal only shows the model's
reply. Only the terminal can do this: the desktop cannot drive or approve
computer-use. `--computer` cannot be combined with `--at`. An older `nimbus`
that sends no answer source cannot approve: upgrade the CLI with the gateway.

**What the terminal lane does and does not do.** Every command is shown to you
in full and approved individually before a single byte reaches the shell —
bytes the model composes accumulate gateway-side until it submits a complete
line. Control characters, escape sequences and invisible/bidirectional
formatting characters are refused outright rather than buffered, so the line
you approve renders as the bytes that will run.

Two consequences worth knowing before you enable it:

- **The shell has NO network access, including `localhost`.** `curl`, `git
  fetch`, `npm install` and anything else that needs the network will fail.
  That is the design, not a limitation to work around, and it is what lets the
  lane add no egress class at all.
- **It is line-oriented only.** `vi`, `less`, `top`, `fzf` and interactive
  confirmation prompts do not work — the shell has no tty, so most of them
  refuse to start on their own. This is the deliberate cost of approving whole
  commands rather than keystrokes.

And one bound stated plainly: approving a line proves you **saw** it, not that
you understood it. A single approved command can still do arbitrary damage
inside its working directory.

If a terminal session refuses with `ERR_CU_SANDBOX_DEGRADED`, the sandbox could
not confine it: on Linux install `bubblewrap` (`bwrap`); on Windows ensure
`nimbus-sandbox-helper.exe` sits beside the `nimbus` binary. The lane spawns a
real shell and will not do so unsandboxed.

**Ctrl-C closes the session on the GATEWAY, and exits `130`.** The session
belongs to the gateway, not to this process, so an interrupt asks the gateway
to close it rather than merely exiting — otherwise a live headless browser
would sit inside an approved envelope, unwatched, until its wall-clock ceiling
expired. A second Ctrl-C stops waiting and prints the recovery command
(`nimbus computer close <id>`) rather than blocking your terminal on a close
that is not landing.

**Refusals you can actually hit, in the order you hit them.** With the shipped
defaults (`enabled = false`, `allowed_lanes = []`) a session refuses with
`ERR_CU_DISABLED` first, then `ERR_CU_LANE_NOT_ALLOWED`. Past those,
`ERR_CU_UNSAFE_LAUNCH` means the launch policy for this session would have been
under-confined (for example a `browser_profile_dir` that is empty or relative —
Chromium with no `--user-data-dir` would run against your real browser profile),
and `ERR_CU_NO_BROWSER` means no Chrome, Chromium or Edge was found: install one,
or point `NIMBUS_CHROMIUM_PATH` at an absolute path to a non-standard install.
Unlike before 2026-08-31, `ERR_CU_NO_BROWSER` now has a local fix — the raw-CDP
driver shipped, so a machine with a Chromium-family browser can open a real
session.

**Exit codes.**

| Code | Meaning |
| --- | --- |
| `0` | The session closed cleanly — no close reason, or an owner-initiated `close`. |
| `1` | The owner denied the session envelope (stderr: `session denied by owner`), or the prompt timed out unanswered (stderr: `no answer (the prompt timed out)`; the audit outcome is `no_answer`). |
| `2` | Refused: no interactive terminal (stdin and stdout; nothing is sent), bad arguments, disabled by config/org policy, an under-confined launch policy, or no Chromium-family browser found. The same code `nimbus exec` uses. |
| `112` | Terminated: action budget exhausted. |
| `113` | Terminated: wall-clock budget exhausted. |
| `130` | Interrupted (Ctrl-C). `128 + SIGINT`, the POSIX convention — the session was asked to close cleanly on the gateway. |

**No pixels ever reach disk.** A screenshot capture is BLAKE3-digested and
discarded in the same expression; only the digest is recorded. No image
file is written on any lane, at any point.

**Org lockoff.** A signed `nimbus.policy.toml` can disable it fleet-wide:

```toml
[policy.capabilities.ai_v2]
computer_use = false
```

Only `false` carries meaning, matching `nimbus exec`'s lockoff.
