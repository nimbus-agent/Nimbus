# Overnight agents

Jobs that run while the computer is idle, their schedule and their digest. Part of the [Nimbus CLI reference](../cli-reference.md), which lists every command, the flags they share, the exit codes and the environment variables.

Standing, owner-configured agent jobs that run on idle local hardware and leave a brief waiting.
**Shipped as PR 1 of 2 (2026-09-07); off by default.** Enable with `[fleet] enabled = true` plus at
least one `[[fleet.job]]` block — both are required, and a config with `enabled = true` and no jobs
is *enabled and not running*, which `nimbus fleet status` reports as two separate fields.

Fleet config changes, from your own `nimbus.toml` (or profile file) or a pack layer, apply to a
running gateway within about 5 seconds, with no restart; this includes owner-only keys such as
`allow_remote`. A run in progress finishes first.

Everything here is local: a fleet brief is written to SQLite and read back by you. Invariant
**I38** pins an unattended run's synthesis to a LOCAL model unless `[fleet] allow_remote = true`
AND the run's remaining call budget covers the call — a frontier key configured under
`[llm.remote.<vendor>]` for interactive `nimbus ask` grants the fleet nothing on its own.

**Subject enumeration (PR 2b) shipped 2026-09-17.** A `[[fleet.job]]` can name a `sweep` kind
instead of one subject, in which case the fleet rotates through a bounded window of subjects each
run — see `sweep`/`max_subjects`/`path_prefix` below, `--subject` on `fleet briefs`, and the
`sweep` field on `fleet list`. `negotiate` remains classified `deferred` rather than eligible, so
it cannot be named as a job's `agent`: no sweep enumerator returns person-shaped subjects, and
turning "the owner built one dossier" into a nightly, unattended dossier on every indexed person
has no consent surface today.

## `nimbus fleet status`

```bash
nimbus fleet status [--json]
```

Prints the `[fleet]` config and a **live** host-activity probe. Touches neither the scheduler nor
the store, so it answers truthfully when the fleet was never constructed at all:

```text
fleet: enabled (running)
  jobs configured:    2
  requires AC power:  true
  min idle seconds:   900
  allow remote:       false (budget 0)
  retention days:     14
  host power:         ac
  host idle ms:       unknown
```

`host idle ms: unknown` is a real answer, not a failure. **Linux never measures user idle** — the
backend reads `/sys/class/power_supply` for power and reports `idleMs: null` with
`source: "power_only"` — because X11, Wayland and headless each answer differently and a server has
no session to be idle from. Admission on Linux is therefore power-only, and every run row records
`host_source` so a brief can never imply an idle check that was not performed.

## `nimbus fleet list`

```bash
nimbus fleet list [--json]
```

Lists every **configured** job (from `[[fleet.job]]`), not only ones that have run, with its
last-success timestamp and consecutive-failure count:

```text
morning-catchup  agent=catchup  interval=86400s  last success=2026-09-07T03:12:44.001Z  consecutive failures=0
```

A job with a `sweep` gains a trailing summary of its enumeration and rotation state, read from
`fleet_job_state` (`fleet.list` already reads that store; sweep progress lives HERE, not on
`fleet.status`, which never touches it):

```text
bus-factor  agent=ownership  interval=86400s  last success=2026-09-17T03:12:44.001Z  consecutive failures=0  sweep=paths max=200 total=843
```

`total` is `null` (rendered `?`) before the job has ever enumerated. An empty enumeration prints
its `emptyReason` alongside the counts rather than a silent `total=0`. When the estimated full
rotation (`ceil(total / max_subjects)` runs, at the job's `interval_seconds`) exceeds
`retention_days`, the line ends with `WARNING: a full rotation outlasts retention; this sweep
cannot report movement` — a subject's predecessor brief would already have expired by the time the
rotation revisits it, so the digest (below) can never show what changed for that subject. In
`--json`, each entry's `sweep` is `null` for a config-named job, or
`{ kind, maxSubjects, pathPrefix, subjectsTotal, cursor, emptyReason, rotationExceedsRetention }`
for a sweep job.

## `nimbus fleet briefs`

```bash
nimbus fleet briefs [--limit N] [--job <name>] [--subject <key>] [--json]
```

Lists synthesised briefs, most recent first — id, job, agent method, creation time. `--limit`
defaults to 20 and is capped at 500 **at the IPC boundary**, not in the CLI (a `brief_markdown`
body can be tens of KB, so an unbounded limit is an unbounded response). `--subject <key>` filters
to one subject's briefs; used **without** `--job`, it is a legitimate cross-job question — two
jobs can sweep the same subject — and is not a table scan (`idx_fleet_brief_subject`). Every row
carries `subjectKey` in `--json`; the human listing shows it in brackets only when it differs from
the job id (a config-named job's subject IS the job, so its output line is unchanged from before
this PR).

Expiry is enforced **on the read path** — `expires_at > now` — as well as by the prune, so an
expired brief is never returned even between prunes; a read surface that still returned one would
make retention a lie. The physical delete runs at **gateway boot** and again at the **end of every
fleet run**, never on a timer of its own — the boot pass runs **unconditionally**, with the fleet
disabled and even when `[fleet]` failed to parse, and is therefore the only one a machine with the
fleet turned off ever gets. Rows written
while it was enabled exist either way, and retention must not hinge on today's typo. Org policy can
raise `retention_days` but never lower it (`retentionMinDays`), and the floor is applied *before*
the scheduler stamps each brief's `expires_at`, not only to the prune.

## `nimbus fleet show <id>`

```bash
nimbus fleet show <briefId> [--json]
```

Prints one brief's full markdown body. A brief that never existed and one that has expired are
**deliberately indistinguishable** (both exit `3`): a distinguishable "it expired" answer would
itself be a retention disclosure.

## `nimbus fleet run <job> [--force]`

```bash
nimbus fleet run morning-catchup
nimbus fleet run morning-catchup --force
```

Runs one configured job right now, bypassing its schedule — both its `interval_seconds` and any
failure backoff it is currently sitting in. NAMING the job is what does that: backoff exists to stop
an unattended loop hammering a failing job, not to refuse an owner's explicit single request, and
the run still records its outcome so backoff re-arms for the scheduled path. `--force` additionally
bypasses the host-admission check (battery / user-active), and nothing else. Neither bypasses
`[fleet] enabled`, org policy, agent eligibility, or the remote call budget — those refuse
identically with or without them.

```text
completed: attempted 1, completed 1, skipped(not due) 0, unattempted 0
```

Two different refusals both report `deferred` and are told apart by the message: *"a fleet run is
already in flight"* (the scheduler's re-entrancy guard fired; no `fleet_run` row was opened) versus
*"the host is on battery or in use"* (a row was opened and admission then said no).

## `nimbus fleet digest`

```bash
nimbus fleet digest [--since <duration>] [--json]
```

Prints what moved since the window began — every job in the **union** of currently configured
`[[fleet.job]]` blocks and any job that produced a brief inside the window, each compared against
its most recent predecessor before the window, with the comparison and non-comparison entirely
local (SQLite in, markdown out; no model call). A job that produced briefs but has since been
removed from config is still reported — never silently dropped — marked `[unconfigured]` so a
reader cannot infer it will run again tonight. `--since` accepts the same duration syntax as
elsewhere (`5m`, `1h`, `90d`) and defaults to `24h`; an unparseable or non-positive value is a usage
error, exit `1`, same as any other malformed flag on this command.

An **empty digest is not an error** — a quiet night (nothing changed, or nothing has run twice yet)
and a broken fleet must not look the same to a script that checks the exit status, so `digest`
always exits `0` when it successfully reaches the store. A job with only one brief in the window
(no predecessor to compare against), a configured job that produced no brief inside the window at
all, a brief whose findings JSON does not match its agent's shape, and a job that changed which
agent it runs between the two compared briefs are each reported under `## Not compared`, not
treated as failures.

**A sweep job (above) renders as ONE section, not one per subject.** It prints a coverage line
(`<agent> · swept <n> of <total> subjects this window · full rotation ≈ <k> runs ≈ <d> days ·
retention <r> days`), every moved subject in full, and unchanged / first-observation (the first 10
keys, `… and N more` in Markdown — `--json` carries every key) / not-summarizable / agent-changed
as counts; `## Not compared` for a sweep is computed at JOB level only, since an individual
subject having "no brief in window" is the expected shape of rotation, not a comparison failure.
When the rotation estimate exceeds `retention_days`, the section says so rather than silently
omitting movement it cannot compute. `--json`'s top-level result gains one additive key, `sweeps`
(empty when no job sweeps); a config-named job's own `jobs[]` entry is unaffected.

**Exit codes** (`nimbus fleet` only): `0` ok — including a `yielded` run, which is a host-activity
boundary stopping a run early rather than a failure, and including an empty digest; `1` usage; `2`
fleet disabled or its store unavailable; `3` no such job or no such brief; `4` run deferred; `5` run
failed.

## `[fleet]` configuration

```toml
[fleet]
enabled            = false   # DEFAULT OFF
allow_remote       = false   # DEFAULT OFF; requires remote_call_budget > 0 or the config is REFUSED
remote_call_budget = 0       # non-local synthesis calls PER RUN, reset at each run boundary
min_idle_seconds   = 900     # ignored on a host that cannot measure idle (see above)
require_ac_power   = true    # blocks on `battery`; `unknown` (desktop/VM/server) still admits
retention_days     = 14      # org policy may RAISE this floor, never lower it

[[fleet.job]]
name             = "morning-catchup"
agent            = "catchup"    # must be a fleet-ELIGIBLE agent; `negotiate` is deferred
interval_seconds = 86400
digest_min_delta = 1          # DEFAULT 1; a metric must move by at least this much to be reported
                               # as "changed" rather than "unchanged within threshold" — values
                               # below 1 are REFUSED (a 0 would report every no-op fluctuation)
enabled          = true       # DEFAULT true; `false` turns this job off (see "Disabling a job" below)
# any other key becomes a param passed to the agent, camel-cased on the way, e.g.:
since_ms         = 86400000   # -> sinceMs, which `agents.catchup` reads
```

Refusals are loud rather than silent, on purpose. `allow_remote = true` with no budget is
**refused** — an unbounded overnight remote grant must not be expressible. A `[[fleet.job]]` block
missing `name`, `agent` or a positive `interval_seconds`, or repeating a `name`, is never
defaulted (a daily schedule they never chose): it is **dropped loudly** (see below). A malformed
`[fleet]` config does not crash boot: the gateway logs loudly, constructs no scheduler, and comes
up with the fleet off.

**A bad job drops only itself.** A bad `[[fleet.job]]` (missing `agent` or `interval_seconds`, an
ineligible agent, a bad `sweep`, `digest_min_delta` below 1, a duplicate name within one file — the
later entry is dropped) no longer disables the whole fleet: that job is dropped, every other job
keeps running, and the drop is reported at error level in the gateway log, in `nimbus fleet status`
and in `nimbus doctor`, naming its layer and file. A dropped higher-layer job never brings a
lower layer's job of the same name back. A bad `[fleet]` TABLE (for example `allow_remote = true`
with no budget) still turns the fleet off.

### Disabling a job (`enabled`) and layered jobs

`enabled` is a reserved job key (it is not passed to the agent as a param); it defaults to `true`.
A job from a higher layer (your `nimbus.toml` over a pack) with the same `name` replaces the lower
one **whole**, not field by field. A **stub** (`name` plus `enabled = false`) silences that name:

```toml
[[fleet.job]]
name    = "pack-nightly"   # a job a pack defines
enabled = false
```

`agent` and `interval_seconds` are required only for a job that is enabled; a stub is always valid,
even when nothing below it defines that name (an orphan stub is inert: not an error, not a dropped
job). It takes effect on a running gateway within about 5 seconds, and job state is kept, so
removing the stub resumes the job where it left off.

`nimbus fleet list` shows the layer each job came from (`layer=<kind>:<id>`) and lists stubs:

```text
morning-catchup  agent=catchup  interval=86400s  last success=never  consecutive failures=0  layer=pack:ops
pack-nightly  disabled (enabled = false, layer=base:base)  disables pack:ops
old-job  disabled (enabled = false, layer=base:base)  disables nothing
```

`nimbus fleet status` adds a `jobs disabled:` count and one line per dropped job, for example
`[error] job mine dropped (<layer>, <file>): <reason>`. `--json` carries the same data.

### Sweep jobs (`sweep`, `max_subjects`, `path_prefix`)

A `[[fleet.job]]` can set `sweep` instead of naming one subject in its own parameters, so the
scheduler rotates through every subject the index can list for that kind, a bounded window per
run:

```toml
[[fleet.job]]
name             = "bus-factor"
agent            = "ownership"
interval_seconds = 86400
sweep            = "paths"       # "paths" | "services" | "symbols" | "terms"
max_subjects     = 200           # REQUIRED when `sweep` is set; integer 1..500
path_prefix      = "packages/"   # optional; "paths"/"symbols" only
```

`sweep`, `max_subjects` and `path_prefix` join the reserved keys, so they never reach the agent as
a parameter. **Refused, never clamped or silently dropped, naming the job and the reason:**

- `sweep` names a kind the agent does not accept — including every not-enumerable agent (`why`,
  `expert`, `impact`, `catchup`, `decisions`, `standup`, `huddle`, `janitor`; see the enumerator
  table below).
- `sweep` is set and the job ALSO sets the parameter that kind supplies (`path`, `service`,
  `file`, `term`) — two sources for one subject.
- `sweep` is set and `max_subjects` is absent, non-integer, `< 1`, or `> 500`.
- `max_subjects` or `path_prefix` is set without `sweep`.
- `path_prefix` is set on `services`/`terms` (neither accepts it), or is the empty string (every
  path starts with `""`, so an empty prefix would silently mean "no narrowing"; whitespace is
  kept verbatim — a path may legally contain spaces, so it is never trimmed).
- `sweep` is combined with `namespace`/`namespaces` on `ghost`/`conflicts` — those fan out to
  paired peers, and a sweep would multiply federated calls under the owner's identity; a sweep
  stays local.

**The four kinds and what they enumerate:**

| `sweep` | Source | Eligible agents | `path_prefix` |
|---|---|---|---|
| `paths` | the ownership pass's own indexed files/directories (git-aware roots only) | `ownership` | yes |
| `services` | configured `[ci.service.<id>]` / `[metrics.dora.<id>]` ids | `oncall`, `changelog`, `ownership` | no |
| `symbols` | distinct code-symbol labels from the filesystem symbol graph | `ghost`, `conflicts` | yes |
| `terms` | consolidated glossary terms | `glossary` | no |

`ownership` accepts both `paths` and `services`; a job picks one. A `symbols` sweep of `ghost` or
`conflicts` is accepted but reports nothing: a sweep stays local, and both speak only of teammates.
Give such a job one `file` instead, and a `namespace` to ask in that one only. A same-named function/type in one file, or the
same file indexed under two roots, share one label and enumerate as ONE subject (a stated bound — see
[`architecture.md` § Spine S2 Subsystems](../architecture.md#spine-s2-subsystems)). `janitor`
cannot be swept: its subject is free text probed for mentions, and the index holds no resource
inventory to enumerate one from.

**Eligible agents** (14 of the 18 served `agents.*` methods): `catchup`, `standup`, `oncall`,
`changelog`, `huddle`, `glossary`, `decisions`, `ownership`, `why`, `ghost`, `conflicts`, `impact`,
`expert`, `janitor`. Excluded: `preflight` and `premortem` (side effects — a HITL prompt nobody is
awake to answer, and durable watcher/tombstone writes), `whyPeek` (synchronous shape, never fires
the completion notification the invoker awaits), and `negotiate` (**deferred**, settled rather
than pending: no sweep enumerator returns person-shaped subjects, and a nightly, unattended
dossier over every indexed person has no consent surface today). The map is TOTAL over the served
methods, so a new agent does not compile until someone classifies it.

**Org lockoff:** `[policy.capabilities.ai_v2] agent_fleet = false` in a signed `nimbus.policy.toml`
halts the scheduler before any hardware probe (invariant I22, tighten-only).
