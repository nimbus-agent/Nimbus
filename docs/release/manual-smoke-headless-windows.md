# Manual Smoke Run Sheet — Headless Release (Windows 11 / PowerShell)

Companion to [`manual-smoke-headless.md`](./manual-smoke-headless.md). The checklist is platform-agnostic; this file is the concrete command sequence for executing it on **Windows 11 with PowerShell 7**. Reusable across headless point releases (`v0.1.x`, `v0.2.0`, …) — substitute the version under test wherever `v0.1.0` is referenced below.

Assumes the four connectors `google_drive`, `gmail`, `google_calendar`, and `github` are authenticated. HITL triggers in §1.3 and §2.8 use Gmail and GitHub. On a different connector mix, swap to whatever HITL-gated write tool you have available — the gating behavior is connector-agnostic.

The Tauri desktop sections (1, 2, 3 of the original checklist) moved to [`manual-smoke-desktop.md`](./manual-smoke-desktop.md) and gate the desktop app's publish for a release, not its headless binaries.

---

## §0. Preconditions (one-time setup)

```powershell
# 0.1 Confirm gateway + connectors are up
nimbus start
nimbus status
nimbus connector list
# verify: 4 connectors, all 'healthy'

# 0.2 Pause one connector to exercise the degraded Connector Health pane
nimbus connector pause google_drive
nimbus connector list
# verify: google_drive shows non-healthy

# 0.3 Note the canonical Windows log dir (hardcoded in paths.ts:33-37)
$logDir = Join-Path $env:LOCALAPPDATA 'Nimbus\data\logs'
Get-ChildItem $logDir

# 0.4 [SKIP] No backup file is needed for the trimmed v0.1.0 smoke — the
# Data panel import/export tests moved to manual-smoke-desktop.md.
#
# DO NOT run `nimbus data export` here today: it deadlocks waiting for HITL
# consent because the CLI does not register a consent handler. (BUG-002 in
# the v0.1.0 smoke run; verify it has been fixed in the build under test.)
```

> **Note on `diag --json`:** the current build wraps JSON output with an ANSI banner header (`T  Nimbus`) and a `Done.` footer, which breaks `ConvertFrom-Json`. Banner-stripping idiom:
>
> ```powershell
> $raw  = (& nimbus diag --json) -join "`n"
> $json = $raw.Substring($raw.IndexOf('{'), $raw.LastIndexOf('}') - $raw.IndexOf('{') + 1) | ConvertFrom-Json
> ```
>
> Top-level keys: `gateway`, `connectorHealth`, `hitl`, `index`, `watchers`, `auditLogTail`. There is no `paths` key — use the hardcoded `$logDir` from §0.3.

---

## §1. Rich TUI (WS6)

### 1.1 Launch

```powershell
nimbus tui
# verify: one column: header, input box, status line counting connectors
# verify: google_drive is counted under 'need attention'
# verify: no stack traces

# In a second PowerShell window:
$log = Join-Path $env:LOCALAPPDATA "Nimbus\data\logs\cli-$(Get-Date -Format yyyy-MM-dd).log"
Select-String 'cli.invoke' $log | Select-Object -Last 1
Select-String '\x1b\[' $log
# first should match a row with argv=["nimbus","tui"]
# second should return zero hits (no raw ANSI in the log file)
```

### 1.2 Streaming (inside TUI)

Type into the input box:

```text
summarize the last 100 commits across my github repos
```

Verify: the working line counts seconds, the answer appears formatted above the input box, printed text does not redraw, and a dim line with the model and the seconds follows the answer.

### 1.3 Inline HITL (inside TUI)

Type:

```text
draft a gmail to my own address summarising what I did this week
```

Verify: the whole prompt is printed, with a box under it (`Approve (a)`, `Reject (r)` selected). Press `r`. The line `✗ rejected <action>` is printed.

If `gmail.draft.create` is not gated on your config, substitute and reject:

```text
open a github issue titled "smoke-test" in <your-test-repo>
```

Quit the TUI (Ctrl+C twice) before the next subsection.

Also in the TUI: type `/` (the commands are listed), run `/connectors`, `/watchers`, `/standup` and `/clear` (the screen is erased and the header and box come back), then an unknown command (it is not sent).

### 1.4 Unsuitable-terminal fallback

Each command prints the fallback notice and drops to the Phase 3 REPL; verify the terminal is sane after exit.

```powershell
$env:TERM='dumb'; nimbus tui; Remove-Item Env:TERM
$env:NO_COLOR='1'; nimbus tui; Remove-Item Env:NO_COLOR
cmd /c "nimbus tui < NUL"
$env:CI='true'; nimbus tui; Remove-Item Env:CI

# Force <20 rows then restore
mode con cols=120 lines=10
nimbus tui
mode con cols=120 lines=40
```

> PowerShell `$null` redirection does not produce a closed stdin handle on Windows; `cmd /c "... < NUL"` does.
> `mode con` is the cmd-shell tool that resizes Windows Terminal for real. `[Console]::WindowHeight = 10` only changes the buffer view, not the OS-reported size, and Ink reads the OS size.

### 1.5 Gateway death

```powershell
# Terminal A
nimbus tui

# Terminal B (within 30s)
nimbus stop
# in Terminal A: the disconnect line appears at once, the input still takes text, '(stale)' in the status line

nimbus start
# in Terminal A: the line goes away and a question can be sent
```

### 1.6 Terminal size

```powershell
mode con cols=80  lines=40   # the boxes follow the width
mode con cols=120 lines=40
mode con cols=120 lines=10   # short: Ink unmounts, exit code 0
mode con cols=120 lines=40   # restore
nimbus tui                   # it has exited: launch it again for 1.7
```

### 1.7 Cancel semantics (inside TUI)

```text
summarize every commit, PR, and email I touched in the last 30 days
```

While tokens stream:

- Press Ctrl+C once. `(canceled by user)` is printed and the status line says `Stopped. Press Ctrl+C twice to exit`.
- Ask again and hold Ctrl+C: the answer stops and the app stays open.
- Ask again and press `Esc`: the answer stops.
- With nothing running press Ctrl+C twice within 2s. Clean exit.

### 1.8 Signal handling

Skip on Windows. The smoke checklist explicitly limits this to Linux + macOS. Windows SIGINT is covered by §1.7.

### 1.9 Paste safety (inside TUI)

The last check of 1.7 closed the app: launch `nimbus tui` again.

Paste this 5-paragraph block (~2 KB) into the input box:

```text
Paragraph one. Lorem ipsum dolor sit amet, consectetur adipiscing elit. Sed do eiusmod tempor incididunt ut labore et dolore magna aliqua. Ut enim ad minim veniam, quis nostrud exercitation.

Paragraph two. Duis aute irure dolor in reprehenderit in voluptate velit esse cillum dolore eu fugiat nulla pariatur. Excepteur sint occaecat cupidatat non proident.

Paragraph three. Sunt in culpa qui officia deserunt mollit anim id est laborum. Curabitur pretium tincidunt lacus. Nulla gravida orci a odio.

Paragraph four. Nullam varius, turpis et commodo pharetra, est eros bibendum elit, nec luctus magna felis sollicitudin mauris.

Paragraph five. Integer in mauris eu nibh euismod gravida. Duis ac tellus et risus vulputate vehicula. Donec lobortis risus a elit.
```

Verify: the paste is not sent, the box shows at most six lines around the cursor, Enter sends the full text, and the conversation shows all of it.

### 1.10 Low-color readability

```powershell
$env:TERM='xterm'; nimbus tui; Remove-Item Env:TERM
```

Verify the `✻ ● ❯` glyphs, the box borders and the yellow lines are still readable.

---

## §2. VS Code extension (WS7)

Ensure the gateway is running:

```powershell
nimbus start
```

### 2.1 Install (Marketplace, VS Code)

VS Code → Extensions → search `Nimbus` → install `nimbus-agent.nimbus-vscode`. Verify icon, publisher, version.

### 2.2 Install (Open VSX, Cursor)

In Cursor → Extensions → search `Nimbus`. Verify it is found via Open VSX and installs cleanly.

### 2.3 Activation + status bar

- Launch VS Code → View → Output → `Nimbus` channel exists.
- Status bar shows `connecting...` then `connected`.

```powershell
nimbus stop
# status bar flips to 'disconnected'
```

In VS Code Settings, set `nimbus.autoStartGateway = true`, then run any Nimbus command.

- Verify the extension auto-spawns `nimbus start` and reconnects.

### 2.4 `Nimbus: Ask` end-to-end

`F1` (or Ctrl+Shift+P) → `Nimbus: Ask` → enter `Summarize the README`. Verify chat panel opens beside editor, tokens stream, markdown renders progressively, **Stop** button toggles enabled/disabled with state.

### 2.5 Selection commands

In any open file:

- Make no selection → `Nimbus: Ask About Selection` → verify error.
- Select a function → `Nimbus: Ask About Selection` → enter prefix → verify selected text is appended.
- Select again → `Nimbus: Search Selection` → verify Quick Pick opens (delegates to `Nimbus: Search`).

### 2.6 `Nimbus: Search`

`F1` → `Nimbus: Search` → enter `pull request`. Verify Quick Pick lists results with title / service / url.

### 2.7 `Nimbus: New Conversation`

`F1` → `Nimbus: New Conversation`. Verify chat panel resets. Issue a new `Nimbus: Ask` and verify it starts a fresh sessionId (check Output channel).

### 2.8 Inline HITL

In the focused chat panel, ask:

```text
open a github issue titled "smoke-test-vscode" in <your-test-repo>
```

- Panel focused: inline card with prompt + Approve + Reject. Press Reject. Card collapses to "Decision recorded: rejected".
- Switch to another VS Code panel before the next ask, then trigger another HITL action. Verify VS Code information-message toast with Approve / Reject.
- Trigger one more, then close the chat panel mid-flight. Verify no extension hang.

### 2.9 Settings reactivity

VS Code Settings:

- Change `nimbus.statusBarPollMs` (e.g. 2000 → 5000). Verify status bar repaints without reload.
- Change `nimbus.askAgent` (e.g. `default` → another agent). Run `Nimbus: Ask`. In the Output channel verify the new `agent` value in the streamed request.

### 2.10 Output channel + logs

`F1` → `Nimbus: Open Logs`. Verify the Nimbus output channel reveals. Toggle `nimbus.logLevel` between `info` and `debug` and verify verbosity changes on the next request.

---

## §3. Cleanup

```powershell
# Restore paused connector
nimbus connector unpause google_drive

# Reset any settings toggled in VS Code (autoStartGateway, statusBarPollMs, askAgent, logLevel)
```

---

## Recording results

Fill in the Results matrix at the bottom of [`manual-smoke-headless.md`](./manual-smoke-headless.md):

| Platform | 1. TUI | 2. VS Code |
|---|---|---|
| Windows 11 | / | / |

Legend: passed / blocked (link issue) / passed-with-caveat (describe inline). A blocker in either column blocks the `v0.1.0` (or `vscode-v0.1.0`) tag. Link an issue, do not flip.
