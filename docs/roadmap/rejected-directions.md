# Rejected Directions

Part of the [Nimbus Roadmap](../roadmap.md).

<a id="rejected-directions"></a>

Directions that were seriously considered and deliberately not taken. They live here rather than in a
commit message because the expensive failure mode is not making the wrong call once — it is making the
same call again in six months without the reasoning. **Each entry names the condition that would
reopen it**, because a verdict is only correct while its premises hold, and some of these premises are
testable.

## Fork VS Code into a Nimbus editor (the Cursor shape) — rejected 2026-08-29

**Proposed:** ship a Nimbus-branded editor built on a VS Code fork instead of the
[`nimbus-vscode`](https://github.com/nimbus-agent/nimbus-vscode) extension.

**Why not.** The fork was standing in for four separate wants, and none of them is best served by it:

| Want | Cheaper instrument |
| --- | --- |
| Distribution / mindshare | The messaging surface above — the only surface that reaches someone who installed nothing — and `nimbus-statuspage`, which was first in the build order when this was written (it was retired on 2026-11-12; its work is the *Status page draft* row of [Phase 17](./phase-17-the-on-call-copilot.md#phase-17--the-on-call-copilot)) |
| UI control the extension API supposedly blocks | **Untested.** The `why`-lens hover is specified and unbuilt. Cursor forked in 2023, before chat participants, the Language Model API, LM tools and inline hints existed |
| Code-writing capability | A different question entirely, rejected separately below |
| Independence from Microsoft's marketplace | Already mitigated: the extension dual-publishes to Open VSX |

Beyond the mismatch, the fork carries a standing cost that does not amortise: a permanent upstream
rebase cadence, three-OS build + sign + notarize + a self-owned updater, an Open VSX-only extension
story (the Microsoft Marketplace terms bar non-VS Code products, which is why every fork ships a
degraded one), and a branding/telemetry scrub on every merge. Against a project this size, with S2
open, that is the whole build capacity. **Cursor's moat was never the fork** — the fork was the entry
fee for a race whose prize is model-plus-UX iteration speed, which is the axis Nimbus is worst
positioned on and the private index gains nothing from.

It also inverts this section's own thesis. "One gateway, N contextual surfaces; the agents are the
product" and "we maintain an editor" are not compatible statements about where the value is.

**Reopens if:** the `why`-lens hover is actually built and the extension host demonstrably blocks the
ambient UX it needs — evidence from a built thing, not an assumption about the API surface. That is a
cheap experiment and it should be run before this is raised again.

## SQLite encryption at rest (SQLCipher) — rejected 2026-09-15

**Proposed:** opt-in `[db.encrypt]`, AES-256 via SQLCipher, key held in the OS Vault — so the local
index is unreadable without the key. Carried as a Phase 4 decision, then deferred to the `v0.1.1`
batch with the trigger "engineering work only — no external dependency".

**Why not. The trigger column was wrong: the blocker is the runtime, not effort.** SQLCipher is a
*fork* of SQLite — it changes the pager for page-level crypto — not a loadable extension, so
`db.loadExtension()` cannot reach it. The only way in is replacing the linked library, and
`bun:sqlite` exposes exactly one lever for that, `Database.setCustomSQLite(path)`, which **is a
no-op on Windows and Linux**. Probed directly on 2026-09-15 with a discriminator that cannot give a
false negative — point it at a nonexistent library, then open a database; a real call must fail
somewhere:

| Platform | Bun | `setCustomSQLite("/bogus")` | Then `new Database(":memory:")` | Verdict |
| --- | --- | --- | --- | --- |
| win32 | 1.3.14 | returns, no throw | opens, `sqlite_version() = 3.53.0` | no-op |
| linux (docker `oven/bun:1.3`) | 1.3.14 | returns, no throw | opens, `sqlite_version() = 3.53.0` | no-op |

macOS is the one platform where the lever is real — which is why `platform/sqlite-runtime.ts` uses
it to bundle a full SQLite there. Shipping at-rest encryption on one platform of three fails
non-negotiable #5. Linking SQLCipher into the compiled binary does not rescue it either: `bun:sqlite`
in a dev run or under `bun test` still uses Bun's own build, so the DB layer would behave differently
in development than in production.

**The failure mode is silent, which raises the stakes on any future attempt.** On plain SQLite
`PRAGMA key = '…'` does **not** error — it returns an empty result and is ignored. An implementation
can therefore set the key, observe no error, report encryption enabled, and write plaintext. Anything
built here must verify positively (`PRAGMA cipher_version` returning non-empty), never by the absence
of an error.

**Rejected substitutes, and why each is worse than nothing:**

| Substitute | Why not |
| --- | --- |
| Encrypt the file on shutdown, decrypt on start | Nimbus is a continuously-syncing daemon, so "encrypted only while stopped" is close to "not encrypted" — while carrying the word *encryption* in the config key. A crash leaves plaintext. It invites precisely the belief it does not earn. |
| Field-level encryption of `item.body` | Destroys FTS5 and vector search over the encrypted column, which is the index's entire purpose. |
| Our own `bun:ffi` binding to SQLCipher | Rewrites the DB layer, every Worker realm and the sqlite-vec path; and sync FFI blocks the event loop. |
| A page-encrypting custom VFS | Hand-rolled crypto in the storage path — the category of thing not to hand-roll. |
| Reporting OS full-disk encryption status | A reasonable feature, but it encrypts nothing. Landing it under this row would let "SQLite encryption at rest" be ticked by something that provides no encryption. If wanted, it belongs in its own row, named for what it does. |

**Reopens if:** `bun:sqlite` gains a real custom-library lever on Windows and Linux, or Bun ships
SQLCipher support directly. Re-run the probe above before designing anything — the whole row rests
on that one API's behaviour, and a doc claim is not a substitute for the two-line experiment.

## Agent-authored code generation — rejected 2026-08-29

**Scope this precisely, because two adjacent things are *not* rejected:** connector write actions stay
planned (Phase 9.7, HITL-gated, `I26`; since shipped), and owner-invoked sandboxed execution already ships
(`nimbus exec`, `I33`). What is rejected is the Cursor/Claude-Code shape — **an LLM that authors and
applies changes to the user's source tree.**

**Why not.**

- **It competes on the weakest axis.** Code-generation quality is frontier-model quality plus harness
  tuning. Nimbus controls neither, and the private cross-service index — the one thing it does own —
  contributes almost nothing to that contest.
- **It costs a load-bearing sentence.** "Fourteen agents, zero write capability, and `nimbus prove`
  reads zero" is much of what makes the Auditor-in-a-Box and insurer audiences in
  [§ Open Source](../roadmap.md#open-source) coherent. That sentence stops being true the moment an
  agent writes.
- **It opens the door `I33` already flags as first to re-examine.** That invariant's scope bound says
  the LLM cannot invoke an execution, *"so no indexed untrusted text reaches the prompt; that is what
  makes one human approval a sufficient boundary."* A code-writing agent over an index full of Slack,
  Jira and email text **is** that agent-callable path: untrusted indexed text → agent → code that
  runs. Rejecting this is not conservatism; it is declining to walk through a door the invariant
  documentation already labelled.
- **Wrong persona.** Guiding principle #7 scopes this product to engineers running systems in
  production. Generating code is not that person's bottleneck.

**Reopens if:** an agent-callable execution path lands *with* a taint barrier — the same problem the
standing-approval taint barrier (shipped as `I55`) in
[Phase 10](./phase-10-the-autonomous-agent.md#phase-10--the-autonomous-agent) already has to solve. Even then the reopening is narrow:
writes only where the index is the reason the change is right (an ownership graph, a decision record,
a comparable incident), never general code generation.

## Default-on browser control and shell automation — rejected 2026-08-29

The general-purpose local-agent projects in this category grant filesystem, shell and browser control
by default. That is the posture, not the capability, being rejected: it is incompatible with
non-negotiable #2 (HITL is structural), and it is the shape behind the exposed-instance incidents
those projects have had.

**Not affected:** the S2 computer-use row is the sanctioned form of the same capability — per-action
HITL by default, explicit per-session opt-in, screenshots that never leave the machine. Take the
reach of these projects; do not take their permissions model.

## A `nimbus prep` meeting-preparation agent — rejected 2026-10-10

**Proposed:** a built-in `nimbus prep` agent that prepares the owner for a meeting, carried in the
Phase 4 `v0.1.1` batch with the trigger "WS6 streaming surface (`engine.askStream`) battle-tested in
the wild".

**Why not.** `nimbus catchup` already covers the need: a read-only digest of what happened across
connected services over a window, weighted by the owner's own involvement (owned services, active
repos, incidents responded to, frequent collaborators), with `--since` and `--service` to narrow it.
A second agent over the same substrate would be a second brief to keep honest under I31 and a second
entry in every compiler-forced agent registration site, for a framing rather than a capability.
`catchup` does not read calendar events, and that is the one thing a meeting-specific agent would
add.

**Reopens if:** owners need a brief anchored to a specific calendar event — its attendees and
agenda — that `catchup`'s window-and-involvement weighting cannot give. That would be a new
capability over calendar items, not this row revived. The `meeting-prep` name in Phase 13 Wave 5's
eval-suite list predates this entry and does not by itself reopen it.

## A quick-ask launcher surface (the Raycast shape) — not taken 2026-11-12

**Proposed:** a Raycast extension as a hotkey surface for asking Nimbus a question and searching
the index. It had a scaffold repository, `nimbus-raycast`, and was third in the client-surface
build order.

**Why not.** It is the surface that differentiates least: a box that takes a question is what every
assistant already offers, and [§ Client surfaces](./client-surfaces.md#client-surfaces) had already recorded that the
recogniser, not a text box, is the product. It is macOS-only. And under [§ Direction](../roadmap.md#direction)
the door that matters next is the one other agents use. The scaffold repository was retired by
owner ruling OR-ECO-6 (2026-11-12).

**Reopens if:** people who use a launcher ask for one, and someone other than the owner will
maintain it.

## A public recipe gallery — not taken 2026-11-12

**Proposed:** `nimbus-recipes`, a community hub and static gallery of signed, shareable recipes,
with its own submission checks.

**Why not.** A gallery needs recipes written by people other than the owner, and none exist yet.
Recipes stay what they already are in the gateway: a share kind that can be created, verified and
replayed. The scaffold repository was retired by owner ruling OR-ECO-6 (2026-11-12).

**Reopens if:** recipes written by other people exist to list.

## Already covered — do not re-file

A 2026-08-29 survey of [OpenClaw](https://github.com/openclaw/openclaw) and Hermes Agent found that
most of what looked adoptable is already on this roadmap. Recorded so the survey is not repeated:

| Capability observed elsewhere | Already lives at |
| --- | --- |
| Self-authored / runtime-generated skills | [S2 § Runtime tool generation](./s2-local-compute-fleet.md#spine-s2); [Phase 14 § Stretch — Tool Generation](./phase-14-agent-evolution.md#phase-14--agent-evolution--ai-v2) |
| Persistent cross-session memory over a local store | [Phase 10 § Core — Agent Memory & Personalization](./phase-10-the-autonomous-agent.md#phase-10--the-autonomous-agent) (long-term episodic memory) |
| Proactive scheduled runs / a pushed morning digest | [Phase 10 § Core — Standing Approvals & Scheduling](./phase-10-the-autonomous-agent.md#phase-10--the-autonomous-agent) (scheduled workflows, morning briefing) |
| Trajectory export for fine-tuning / RL | [Phase 14 § Stretch](./phase-14-agent-evolution.md#phase-14--agent-evolution--ai-v2) (tool-use trace dataset builder; local model fine-tuning, moved there from Phase 10) |
| Any OpenAI-compatible endpoint; many providers | [Phase 14 § Bring-Your-Own-Model Routing](./phase-14-agent-evolution.md#stretch--bring-your-own-model-routing) (formerly *Carried into S7*) — "a local OpenAI-compatible runtime", still open when [S2](./s2-local-compute-fleet.md#spine-s2) closed, re-homed there 2026-10-10 |
| Ten-plus messaging channels | **Partially.** The agent intent shipped as the messaging surface in [§ Client surfaces](./client-surfaces.md#client-surfaces) (2026-08-30); channel breadth beyond Slack/Teams is deliberately *not* committed |

The one genuinely uncovered gap the survey found was not a capability at all — it was that the
messaging surface which already shipped could not reach the agents. That gap is closed; see
[§ Client surfaces](./client-surfaces.md#client-surfaces).
