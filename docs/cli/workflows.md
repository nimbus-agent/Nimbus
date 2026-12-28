# Workflows and watchers

Saved steps that run on demand or on a schedule, and notices when something happens. Part of the [Nimbus CLI reference](../cli-reference.md), which lists every command, the flags they share, the exit codes and the environment variables.

## Workflows

### `nimbus workflow save <name> --file <path>`

Save a YAML script as a named reusable workflow pipeline. The **name is positional** and the file comes from the required `--file` flag; there is no `--name` flag. If the file declares a different `name:`, the CLI warns (`file declares name "x"`) and saves under the name you passed. A file with no `name:` takes its name from the file name, and the note says so (`file has no name; "x" is its file name`).

```bash
nimbus workflow save weekly-cleanup --file ./weekly-cleanup.yml
nimbus workflow save weekly-cleanup --file ./weekly-cleanup.yml --description "Friday tidy-up"
```

`--description <text>` overrides the description parsed from the file.

**Scheduling (Phase 10 SA4).** `--schedule "<cron>" [--tz <IANA zone>]` runs the workflow on a schedule, with no one at the terminal. The expression has the five standard fields (minute, hour, day of month, month, day of week; `*`, numbers, lists, ranges and steps; `@hourly`, `@daily`, `@weekly` and `@monthly`); names (`MON`, `JAN`), `L`, `W`, `#`, `?` and a seconds field are refused, and so is any schedule that can fire twice within **five minutes**. The zone defaults to this machine's and is stored when you save. The gateway accepts a schedule only from your CLI or desktop on the local socket (this command declares itself the CLI first); a workflow with a model (`run`) step cannot be scheduled. A save with no `--schedule` clears the old one, so does any edit from another kind of client, and any change to the steps changes the content hash a standing rule is bound to. A scheduled run asks nobody: a write that a live standing rule covers runs under the rule, and a write with no rule **stops the run** (see `nimbus workflow resume`). If the gateway was down at fire time, a miss of at most an hour runs once when it comes back; an older miss is skipped and recorded. `nimbus schedule list` shows what is scheduled.

**Step kinds (Phase 10 SA2).** Each entry of `steps` is a `run` prompt (the default, `kind` optional) or one of two deterministic steps that involve no model:

```yaml
steps:
  - kind: query
    label: old-read-mail
    query:
      service: gmail
      type: email
      where:
        - { metadata: labelIds, notContains: UNREAD }
        - { metadata: labelIds, contains: INBOX }
        - { olderThanDays: 60 }
      select: metadata.threadId   # id, external_id or metadata.<key>
      distinct: true
      limit: 200                  # required, at most 500
  - kind: write
    tool: gmail_thread_archive    # a wave 2 or 3 connector write
    input:
      threadId: { from: old-read-mail, column: metadata.threadId }
```

A `write` input is `{ const: <json> }` or `{ from: <an earlier query label>, column: <what it selects> }`; it can never read a `run` step's output. The write runs once per selected id and **asks you for each one**, with the typed preview and the current state of its target. `workflow save` validates both kinds (an unknown key, a wave 4 or mail-send tool, or a bad reference is refused with -32602) and `workflow run` validates them again. A workflow with no `run` step needs no model vendor. A `paramsOverride` for a `write` or `query` step's label is refused. The gateway derives how a run started from the connection's declared client kind (`cli`, `ui`); a `trigger` or `provenance` parameter is refused, and `--dry-run` shows both kinds without running them.

**Conditional steps: the `when` guard.** A `run` or `write` step may carry `when`, a comparison over the **count** of an earlier `query` step (the number of values it selected in this run), so a workflow can act only when there is something to act on:

```yaml
  - kind: write
    label: archive-old
    when: { count: old-read-mail, gt: 0 }   # gt, gte, lt, lte, eq or ne, against an integer
    tool: gmail_thread_archive
    input:
      threadId: { from: old-read-mail, column: metadata.threadId }
  - kind: run
    label: nothing-to-do
    when: { count: old-read-mail, eq: 0 }   # a list of up to 4 comparisons means ALL must hold
    run: "Say in one line that the inbox has no old read mail."
```

`count` names an earlier `query` step (never a `run` or `write` step, so the model can never decide which write runs); a `query` step is never guarded. The operand must be an integer from 0 to one below that query's `limit`, and a comparison that is always true (`gte 0`) or never true (`lt 0`) is refused; equivalent forms (`ne 0`, `gt 0`) are stored as written and hash differently. A row that carries `when` is parsed strictly (a guarded `run` row with no prompt, an unknown key or a bad `when` refuses the whole workflow). A workflow that uses `when` has at most 100 steps and at most 50 guarded steps. A step whose guard is false is recorded `not_taken` (with the observed counts), asks nothing, calls no model and dispatches nothing; the run goes on and ends `done`, and the run's audit row carries `stepsNotTaken`. When a query hit its `limit` the count is only a lower bound, so on such a query only `gt`, `gte` and `ne 0` can hold. `--dry-run` from the owner's CLI or desktop evaluates each guard against the index as of now (`would run` / `would not run`), and from any other client shows the guard text without counts. **A standing rule may cover a guarded write only when every comparison needs presence**, that is, is false at a count of zero (`gt`, `gte`, `eq` with a positive operand, `ne 0`): a failed sync, a lapsed credential and an empty index all read as zero, so a guard such as `eq 0` could otherwise trigger an unattended write because a connector broke. A step with such a guard always asks (an unattended run stops and waits), and `nimbus approve add` refuses it with that reason; the rule's approval text names the condition on a `Runs only when:` line. Resuming a blocked run re-evaluates the blocked step's guard on fresh counts: if it no longer holds the resumed run stops there with the status `condition_lapsed` and runs nothing after it; run the workflow again to evaluate every guard fresh.

---

### `nimbus workflow list`

List saved workflow pipelines.

```bash
nimbus workflow list           # a table: name, steps, schedule, source, updated
nimbus workflow list --json    # the gateway payload, including each workflow's stored steps
```

The table never prints the stored steps (a saved workflow can run to hundreds of kilobytes); `--json` prints them, and is what a script should parse.

---

### `nimbus workflow export <name> --out <file> [--author <label>] [--force]`

Sign a saved workflow so a teammate can import it (I59). The gateway parses the stored steps with the import rules and signs a bundle with this install's share signing key (the one `nimbus share` uses; no new key). The CLI writes the file (convention: `<name>.nimbus-workflow.json`) and refuses to overwrite an existing file without `--force`. It prints the signer fingerprint (32 hex): send it to your team through another channel, since an importer compares it before approving.

An export is refused, naming the step, when the workflow holds a model (`run`) step (a bundle holds deterministic `query` and `write` steps only), has more than 50 steps or 128 KiB of steps, has a name that is not 1 to 64 letters, digits, dot, dash or underscore, a description over 500 characters, or a step whose text looks like a credential (a heuristic). The workflow's schedule is never exported, and the bundle has no field for a schedule, a standing rule, a trigger or a credential. `--author` is a label of up to 64 characters that the importer sees marked UNVERIFIED. One `workflow.export` audit row records the hashes and the fingerprint. Owner kinds only; refused over the LAN and in a `--demo` root.

```bash
nimbus workflow export weekly-cleanup --out weekly-cleanup.nimbus-workflow.json --author "platform team"
```

---

### `nimbus workflow import <file> [--replace] [--accept-signer-change] [--signer <fingerprint>] [--schedule "<cron>" [--tz <zone>]] [--dry-run]`

Import a signed workflow bundle (I59). Nimbus verifies the signature, then shows you a prompt on this terminal with: the signer's fingerprint (and how often you imported from it), the bundle's author and description (both UNVERIFIED, written by the bundle), whether it creates a workflow or REPLACES yours (with the old content hash), the schedule you asked for (a bundle cannot carry one), what the steps can do (writes with their wave and action type, reads, which index values flow into which write) and then every step verbatim. The workflow is written only after you answer that prompt yourself: `--yes`, a script and an old client are refused, and a delegate is never asked. Nothing is stored before then, and a change to the target while you were being asked cancels the import (`ERR_WORKFLOW_IMPORT_CHANGED`).

- `--dry-run` prints the prompt text and stops: nothing is written and nobody is asked.
- `--signer <fingerprint>` (at least 12 hex characters) pins the key you expect; another key is refused before the prompt. Get the fingerprint through a channel the bundle does not travel on (a message from the author, not a note beside the file): anyone who can replace the file can replace a fingerprint published next to it.
- `--replace` is required when a workflow of that name exists. When that workflow was last imported from a different signer you also need `--accept-signer-change`, and the prompt carries a line in capitals.
- `--schedule "<cron>" [--tz <zone>]` schedules the imported workflow in the same approval (the rules of `workflow save` apply; a bundle never schedules itself). Without it the workflow is unscheduled, and replacing a scheduled workflow clears its schedule (the prompt says so). An unattended run still stops at a write no standing rule covers and notifies you.
- A bundle older than one you already imported from the same signer (`ERR_WORKFLOW_IMPORT_STALE`, also after you delete the workflow) is refused; ask the author to export it again. Re-importing the exact bundle you imported before, after deleting the workflow, restores it through the same prompt.

An import creates no standing rule and inherits none: every write still asks you, with its own preview, until you create a rule yourself with `nimbus approve add`. Runs of an imported workflow count toward approval learning like any other. `nimbus workflow list` shows each workflow's `source` (`local`, or `imported` with the signer fingerprint and whether it was edited since). Owner kinds only; refused over the LAN and in a `--demo` root.

Stated bounds: the signature proves a key, not a person; there is no trusted-signer list and no revocation (each import is approved over its exact text); the replay floor and `issuedAt` are local and the exporter's clock; a very long valid workflow is still a lot to read (bundles are capped at 50 steps and 64 KiB of prompt).

```bash
nimbus workflow import weekly-cleanup.nimbus-workflow.json --signer 3fa91c0d5b7e --dry-run
nimbus workflow import weekly-cleanup.nimbus-workflow.json --signer 3fa91c0d5b7e --schedule "0 6 * * 1-5" --tz Europe/Berlin
```

---

### `nimbus workflow unschedule <name>`

Clear a workflow's schedule (Phase 10 SA4). The workflow, its runs and its standing rules are untouched.

```bash
nimbus workflow unschedule weekly-cleanup
```

---

### `nimbus workflow resume <runId> [--discard] [--json]`

Continue a scheduled run that stopped at a write step no standing rule covered (Phase 10 SA4). The gateway told you when it stopped: one OS notification, "Workflow <name> is waiting for you: step <label> needs your approval", and `nimbus schedule list` prints this exact command. Resume runs from the blocked step **on your terminal with the normal prompt** (a standing rule you have since created may cover it); it re-runs the workflow's declared queries first, so it acts on what matches now, not on what matched when the run stopped. The blocked run is finished as `abandoned` and the continuation is a new run that records `resumedFrom`. `--discard` abandons the blocked run, runs nothing, and lets scheduling continue.

The gateway refuses a resume when the run is not blocked, was recorded before schedules existed, or when the workflow was edited after it blocked (`ERR_WORKFLOW_CHANGED`: run it again instead); when the workflow is running right now (`ERR_WORKFLOW_BUSY`); and from any client that is not your CLI or desktop. While a workflow has a blocked run, its later scheduled fires are recorded as skipped ("waiting for approval") with no new run and no second notification. A run that blocks has already read the target's current state for its preview (the standing-rule check comes after that read, because a rule's guard can need it), so a blocked run makes one gated, ledgered read of the target and no write.

```bash
nimbus workflow resume 3f2a9c1e-... 
nimbus workflow resume 3f2a9c1e-... --discard
```

---

### `nimbus schedule list [--json]`

Every scheduled workflow with its cron expression and zone, its next and last fire (in that zone), the status of its last run, and, for a workflow that is waiting on you, the step and the exact `nimbus workflow resume <runId>` to run. Read-only.

```bash
nimbus schedule list
nimbus schedule list --json
```

---

### `nimbus workflow run <name>`

Run a named workflow pipeline. Same engine and same flags as [`nimbus run`](./asking.md#nimbus-run) — it executes immediately unless a preview is asked for; HITL gated. It declares the connection as the owner's CLI first (like `nimbus ask`), which is what lets a write step of the workflow carry your provenance for a standing rule.

```bash
nimbus workflow run weekly-cleanup
nimbus workflow run weekly-cleanup --dry-run    # Preview only
nimbus workflow run weekly-cleanup --no-ttv     # Preview first, abort if any step is flagged HITL; otherwise run
nimbus workflow run weekly-cleanup --json       # Raw JSON result instead of the one-line summary
```

The steps stream as they run; after them a real run prints one summary line (`Workflow run done: 3 steps, 3 ok, 0 failed (run <id>)`), then the reason of each step that failed. The exit code is 1 when the run failed, was cancelled or stopped to wait for an approval, with `--json` too. `--dry-run` and `--json` print the full JSON result, and a dry run's `hitlActions` are only visible there. `nimbus workflow resume <runId>` prints the same summary line, and takes `--json` as well.

---

### `nimbus workflow delete <name>`

Delete a saved workflow pipeline. A name that does not exist is an error (exit 1).

```bash
nimbus workflow delete weekly-cleanup
```

---

## Watchers

### `nimbus watch list` / `pause <id>` / `resume <id>`

Inspect and toggle scheduling on watchers over the IPC `watcher.*` surface. A watcher is created and deleted in the desktop app or with the IPC methods `watcher.create` and `watcher.delete`; there is no CLI command for either. A watcher that fires only notifies: it does not run a workflow.

```bash
nimbus watch list                # All watchers + enabled state + last-fired time
nimbus watch pause <watcher-id>  # Stop firing without deleting
nimbus watch resume <watcher-id> # Re-enable a paused watcher
```

An id that no watcher has is an error (exit `1`).

Output is JSON in all forms, and `--json` is accepted: pass it in scripts, because the next major version prints text without it. Each row carries its full `id`, which is the key `[watcher.chatops]` needs.

#### `[watcher.chatops]` - a ChatOps notice when a watcher fires (2026-11-16)

Off by default. When an opted-in watcher fires, ONE fixed-template notice is posted to ONE destination you choose: either the Slack `notify` channels that your signed org policy lists for the `namespace` you name (this needs that policy), or, with no org policy, the single Slack channel id you pin in `channel`. Set one of the two, not both (both set, or an invalid `channel`, posts nothing and logs one warning). It needs `[chatops] enabled = true` with Slack enabled; Teams is not reachable through this path. A signed org policy always wins over `channel`: while one is active, the pin posts only if the policy lists that channel as a `notify` channel (a policy that says nothing about ChatOps therefore blocks it).

```toml
[watcher.chatops]
enabled = false            # master switch
namespace = ""             # the policy namespace whose notify channels receive the notice; "" = not used
channel = ""               # OR one Slack channel id (C... or G..., not a DM, a name or a URL) pinned by you, read at gateway start
watchers = []              # FULL watcher ids that may post (copy one from the notice or from `nimbus watch list`); "*" = every watcher
min_interval_minutes = 60  # 5 to 1440: per-watcher minimum gap between posts
max_per_hour = 10          # 1 to 60: cap across all watchers in a sliding hour
```

The text is `Nimbus watcher "<name>" (<id>) fired: <n> new match(es) of <condition type>.` and nothing else: never an item title, service, body or summary. `<name>` is the watcher's name reduced to letters, digits, spaces and hyphens (`unnamed` if nothing survives) and is display only; the watcher is opted in by its `<id>`, never by its name (an entry in `watchers` that looks like a name is ignored, and `nimbus config explain watcher.chatops` says so). `<n>` is at most 5 and reads `<n> or more` when the five-row candidate limit was hit. A fire that was not posted (inside the interval, over the hourly cap, held too long during startup, or after a failed post) is counted and reported by that watcher's next notice (`k earlier fire(s) not posted`). A post that fails takes no post slot, but `max_per_hour` failed attempts in an hour pause every watcher's notices until the hour slides (one log line). Each channel post appends one `chatops.watcherNotice` row to the egress ledger before it is sent (`nimbus egress`), and a failed append sends nothing. `[watcher.chatops]` is read at gateway start, is not pack-settable and has no IPC method; a demo gateway and a gateway without ChatOps post nothing. Limits are kept in memory, so a restart can post once per opted-in watcher.
