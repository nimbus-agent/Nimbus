# Spine S2 Subsystems — Local Compute Fleet

<a id="spine-s2-subsystems"></a>

Part of [Nimbus Architecture](../architecture.md).

Since 2026-11-26 the phase number is the build order (the earlier Sequencing Spine overlay is retired; S1 to S4 are
shipped records) — see [`roadmap.md`](../roadmap.md). On 2026-11-30 the planned phases were reordered and
renumbered ([`roadmap.md` § Build order](../roadmap.md#build-order)): Desktop Distribution is now Phase 9,
Compliance Receipts 11, Security Engineering 12 and the AI Engineering Loop 13; no subsystem described
here moved. S1 (Local Brain) made the local index answerable and
shipped the egress ledger, the fourteen read-only agents and the answer-quality set; those live in
the other pages of this document. **S2 (Local Compute Fleet)** makes local compute *usable*: six capabilities
that let the gateway run code, drive a browser or a shell, understand media, author its own tools,
work overnight, and — the one that reaches outward rather than inward — route to a frontier model
you bring yourself.

Everything in S2 is **default off**. Not one of these capabilities does anything on a stock
install; each needs an explicit `nimbus.toml` opt-in.

The S2 capabilities can additionally be locked off org-wide by signed policy (`I22`,
`EnforcedPolicy.capabilitiesDisabled`). `[policy.capabilities.ai_v2]` carries the names in
`AI_V2_CAPABILITIES`: `code_execution`, `computer_use`, `tool_generation`, `multimodal_input`
and `agent_fleet` each gate one S2 capability; `local_finetuning` is config-forward and gates
nothing yet; and `user_mcp_model_access` gates no S2 capability but the engine agent being offered
the tools of user MCP servers registered with `--model` (I42), enforced at that tool source,
fail-closed, and read per turn (a turn already in flight keeps the tool list it built); `mcp_capture` gates agent-submitted notes arriving over MCP (I28), read per call; `mcp_action` gates the I28 act door (agent-proposed connector actions), read per call; and `connector_write_model_access` gates `connector.writesEnable` (the owner's opt-in to model connector writes, Phase 9.7), read per call and fail-closed when the policy cannot be read; and `standing_approvals` gates creating or resuming a standing approval rule and every rule firing (Phase 10 SA3, I55), read per call and fail-closed when the policy cannot be read; and `toolgen_model_access` gates offering saved generated tools to the model (I60). **Cloud model
routing is the exception and has no lockoff name of its own** — it is governed by the per-vendor
`[llm.remote.<vendor>] enabled` opt-in and, gateway-wide, by the local `[llm] enforce_air_gap`,
which refuses every non-local route rather than one named capability. A signed org policy cannot
reach it today; that is a real gap in the lockoff surface, not a design choice, and it is the one
S2 capability an org administrator cannot turn off from the policy anchor.

## The shared gate shape

Every S2 capability that reaches outside the gateway ships a **dedicated gate module** rather than
an executor action type, and they are deliberately the same shape so a reader who knows one knows
the rest. (Fleet is the exception and has none: a fleet job is read-only, so configuring it IS the
decision — what it needs instead is `I38`'s locality decorator, below.)

| Subsystem | Gate | Invariant | Static rule |
|---|---|---|---|
| Sandboxed code execution | `exec/exec-gate.ts` `runExecution()` | `I33` | `D23` |
| Computer use (browser · terminal) | `computer-use/cu-gate.ts` `runAction()` / `openSession()` | `I35` | `D26` (4 rules) |
| Media understanding | `multimodal/media-gate.ts` `understandArtifact()` | `I37` | `D27` (2 rules) |
| Runtime tool generation | `toolgen/toolgen-gate.ts` `createGeneratedTool()` | `I39` | `D29` (4 rules) |
| Saved-tool durability | `toolgen/toolgen-saved-store.ts` `readVerifiedSavedTool()` | `I40` | `D29(d)` |

**Why not `ToolExecutor.gate()`.** The executor's HITL gate (`I2`) is shaped around **connector
dispatch**: it pairs every gated action with a dispatcher and an `EgressSink`, and its frozen
`HITL_REQUIRED_BACKING` set is mostly connector writes. Not one of the
gates above guards a connector call — they guard a local OS surface, a local model, a local
filesystem artifact, or a Nimbus-brokered request. Routing them through the executor would need either a widened `PlannedAction` or a
synthetic action type that dispatches to nothing, and it would put arbitrary code execution inside a
frozen set whose meaning is the opposite. The dedicated gate is also the established pattern for
high-blast-radius **local** capabilities — `share/share-gate.ts` (`I27`),
`tribal/tribal-write-gate.ts` (`I25`), `federation/preflight-gate.ts` (`I24`) — each one greppable
chokepoint that a static `D`-rule confines, each taking approval as an injected dependency so it is
unit-testable without the engine.

**The order inside a gate is itself the invariant.** All four run the same sequence, and the
sequence is what the enforcement test pins:

1. Refuse when the capability is off by **local config**. Before consent, so a disabled capability
   never advertises its own existence by prompting.
2. Refuse when off by **resolved org policy** (`I22`). Also before consent — and fail *closed* when
   the policy accessor is absent, rather than defaulting to enabled.
3. For a gate that SPAWNS, assert the **sandbox will confine this exact policy**, still before
   consent, via `SandboxRunner.canConfine(policy)` — never `degradedReason() === null` (non-null on
   Windows even when the runner is fully active) and never `isFullyActive()` (reports a Linux helper
   used solely for per-host network filtering, which a no-network policy never touches). Both are fail-closed bugs `I33` already paid for. This step is where the four
   gates differ most: `exec` and the computer-use **terminal** lane assert `canConfine` directly;
   `toolgen` asserts it AND then runs a live probe, spawning a nine-line inline child against a
   sentinel the gate wrote outside every manifest grant and proved readable from the parent first,
   with any read failure counting as denial; the computer-use **browser** lane cannot use
   `SandboxRunner` at all and asserts its exact launch policy instead (below); and `media-gate`
   spawns nothing, so it has no analogue.
4. Read the subject **once** — the script body, the buffered command line, the drafted tool. Re-read
   at spawn time is a TOCTOU that defeats the gate, because here the human *is* the boundary.
5. Obtain the **local owner's approval of the verbatim subject**, never a digest — a digest is a
   rubber stamp with extra steps — over a per-capability `ConsentBroker` binding, fail-closed on TTL.
6. Only then act.

Every outcome appends one audit row whether it ran or not. `audit_log.hitl_status` is
CHECK-constrained to `approved` / `rejected` / `not_required`, so a refusal-before-consent and an
owner denial both record `rejected` and are told apart by `outcome` in the payload;
`not_required` is deliberately never used for an actuating outcome, where it would read as "ran
without needing approval".

## Sandboxed code execution (`exec/`, `nimbus exec`)

`nimbus exec` runs a script the owner has approved verbatim, inside the platform sandbox, with
`permissions.network` **empty by construction** — a requested net grant is rejected with a named
error, never silently dropped.

"No network" **includes loopback**, and loopback is the property that matters. The interesting
target is not the internet; it is the Gateway's own surfaces — the JSON-RPC IPC socket and the
`127.0.0.1` HTTP API with its `agents` / `resolve` scopes and its `I13` write surface. A sandbox
that blocked the internet and allowed loopback would be a privilege-escalation path out of the very
confinement the owner consented to. It holds today through three unrelated mechanisms:

| Platform | Mechanism with an empty `permissions.network` | Loopback reachable? |
|---|---|---|
| Linux | `--unshare-net` | No — a fresh netns has its *own* loopback; the host's `127.0.0.1` is not in it. |
| macOS | SBPL `(deny default)` with no `(allow network-outbound ...)` rule emitted at all | No — with no hosts there is no network allow rule, so the default denial covers loopback. |
| Windows | AppContainer with no `internetClient` capability | No — AppContainer blocks loopback absent an explicit `CheckNetIsolation` exemption. |

Three independent implementation accidents is the most fragile way for a property to be true, which
is why it carries a named per-platform integration test rather than a comment.

**Scope bound:** CLI/owner-only. The LLM cannot invoke an execution, so no indexed untrusted text
reaches the prompt — that is what makes one human approval a sufficient boundary here, and it is the
assumption to re-examine first when an agent-callable path lands. `I11` is correspondingly not
exercised and no `egress_ledger` row is appended, by construction rather than by omission.

## Computer use (`computer-use/`, `nimbus computer`)

A HITL-gated loop over two lanes, laid out deliberately parallel to `exec/` — `cu-gate.ts` to
`exec-gate.ts`, `cu-actuate.ts` to `exec-run.ts`, `cu-consent-broker.ts` to
`exec-consent-broker.ts` — plus what the lane model adds: `cu-session.ts` (the envelope),
`cu-classify.ts` (structural classification), `cu-terminal-buffer.ts`, `cu-boot-reconcile.ts`, and
the drivers under `cu-lanes/`. The whole `computer.*` IPC namespace is LAN-forbidden (`I5`) and
absent from the Tauri allowlist (`I7`), for the same reason `exec.*` is: `computer.act` is
RCE-class and `computer.approvalRespond` is the owner answering a prompt, which no remote peer may
answer on their behalf.

**Every prompt goes to the connection that opened the session, and only a person's answer counts
(owner ruling OR-MCU-2).** The two brokers are unicast (`computer-use/cu-unicast-broker.ts`, no broadcast
arm): `computer-rpc.ts` builds the gate deps per connection, the envelope prompt goes to the opener, and
every action prompt goes through the session's open-time channel, never the caller's, so whoever calls
`computer.act` (or a model turn bound to the session) cannot receive or answer its own prompt. An answer
counts only from that connection and only with `answerSource: "human"` (a client's claim, not proof a
person answered; a non-human or missing source is denied); a connection that goes away settles its
prompts as denials.

**The model drives a session the owner opened, from the terminal only (OR-MCU-1).** `nimbus ask
--computer <session-id>` binds one OPEN session to that turn: a `cli` caller only
(`COMPUTER_USE_OFFER_BY_KIND`), not demo-rooted, not point-in-time, a session this process holds open
(`liveSessionLane`). `engine/agent.ts` then offers that lane's tools per request over run deps only. Each
actuating step is approved in the terminal running `nimbus computer`. The desktop can neither drive nor
answer computer-use (I7 unchanged; a stated limit). Static D26(d) confines the binding.

**Two approvals, not one.** The owner approves a **session envelope** up front — lane, target, the
full origin list, the action budget, the wall clock — and that envelope is immutable: widening it is
unrepresentable rather than merely disallowed. Then every *actuating* step takes its own single-use
approval. The HITL class is derived **structurally from the gateway-observed target**, never from
the model's own description of what it is about to do.

**The two lanes diverge on confinement, and the difference is stated rather than smoothed over:**

- The **browser** lane is *not* `SandboxRunner`-confined. `SandboxRunner` cannot carry a CDP control
  channel on any of the three platforms (macOS `(deny default)` denies `network-bind`; the Windows
  AppContainer helper forwards no fds 3/4; Linux and Windows both need `nimbus-sandbox-helper` for
  any network-bearing policy, which CI does not install). It is confined instead by Chromium's own
  sandbox — the launch assertion refuses `--no-sandbox` and its siblings — a Nimbus-owned
  `--user-data-dir`, the CDP request policy, and headless plus `Browser.setDownloadBehavior: deny`.
  Its outbound requests are ledgered per `(origin, verdict)` by the live `browser` egress class.
- The **terminal** lane *is* `SandboxRunner`-confined: its only channel is stdio, so the CDP
  objection does not apply, and `canConfine(policy)` is asserted before consent over the policy that
  actually spawns. It adds **no egress class at all**, because `permissions.network` is `[]` by
  construction — proven per platform by a test that first runs the same `curl` through an
  unconfined shell as a positive control, without which "zero server hits" would pass for any
  reason at all.

The terminal lane's own clause: **no byte reaches the shell before the owner has approved the
complete line.** Bytes accumulate in a gateway-side buffer; a per-keystroke write path violates this
even if every keystroke is individually classified, because inside `vi` or `fzf` a single character
*is* the destructive action. `classifyTerminalAction` returns `actuating` unconditionally and takes
exactly one parameter, so the model's description cannot reach it — enforced by arity, not
convention. The buffer also refuses what the shell would happily ignore: bidirectional overrides,
zero-width characters, U+2028/9 and the BOM (Trojan Source, CVE-2021-42574), because on this lane
the rendered prompt *is* the boundary and a right-to-left override makes what the owner reads differ
from the bytes that run. Homoglyphs remain out of reach and are the stated residual.

Screenshot pixels are BLAKE3-digested and never written to disk. The **screen** lane is a
config-forward name only: `KINDS_BY_LANE.screen` is an empty set, total over `CuLane`, so every kind
proposed against it is refused out of envelope and a third lane is a compile error rather than a
silent gap.

## Multimodal I/O (`multimodal/`, `nimbus media`)

A budgeted, resumable pass that turns local and cloud-backed media into searchable derived items.
Audio and video are transcribed by a local `whisper-cli` after an `ffmpeg` transcode; still images
and a small number of uniformly sampled video frames are captioned by a local Ollama-served VLM. The
result is stored as **derived items** (`nimbus:video_understanding`, `nimbus:image_understanding`)
rather than a new table, so it joins the existing index, embedding and search paths unchanged — and
its text is pinned to the LOCAL embedder, so nothing extracted from a file can reach a remote one by
the embedding path.

**The gate shipped before the thing it gates.** `media-gate.ts` landed in PR 1 carrying only its
local arm, when there was not yet a remote path to gate. That is the browser lane's lesson stated as
a rule: retrofitting a chokepoint onto code that already reaches the resource is how a bypass gets
built. PR 4 added an *arm* to an existing gate rather than a gate.

Order inside the gate:

1. Resolve modality from `media-source-registry.ts` plus mime and extension. An unresolvable
   artifact is **skipped with a reason**, never guessed at.
2. Resolve the provider. Locality is **derived** from `provider.isLocal` (`I34`), never passed in.
3. A non-local provider requires a durable, artifact-scoped grant for **this** artifact. No grant
   means **refuse** — never fall back to remote, and never prompt from inside a pass.
4. A local provider that is unavailable means **refuse**, not degrade to remote. Same fail-closed
   posture as `enforce_air_gap`.
5. Only then hand bytes to a model.

**Images are the only modality with a remote tier**, and it is closed by two independent mechanisms:
`media-grant-store.ts` refuses to *write* a grant row whose modality is `av`, and
`build-media-pass-deps.ts` resolves every non-image candidate to the local composite regardless of
what the store holds. Remote STT is therefore refused by construction, not by check. A grant WIDENS
what may happen and never narrows what an artifact could already do locally.

The remote arm reuses the vendor's existing `[llm.remote.<vendor>]` Vault credential **without
inheriting its capability**: a key that already works for `nimbus ask` grants nothing here on its
own. Consent lives in the CLI (`nimbus media allow-remote`'s enumerated preview and `[y/N]`
confirmation), not a gateway-side broker — a broker with no in-pass caller would be a module that
only ever answers "no".

## Runtime tool generation (`toolgen/`, `nimbus tool`)

The owner describes a capability; a model drafts a tool **body and input schema** into a
Nimbus-authored skeleton; the owner approves the verbatim artifact; the tool runs sandboxed.

**The model's cooperation is not required, which is what makes one human approval sufficient here.**
The manifest is Nimbus-constructed with `permissions.network: []` **by construction** (a requested
grant is rejected, never dropped), so a body that ignores the supplied helper and calls raw
`fetch()` simply fails at the OS on all three platforms. The transport, the request-issuing helper
and the manifest are all Nimbus-authored; the model fills a hole in a template it does not control.

The one door out is the **broker**, `toolgen-broker.ts`, reached over a custom `nimbus/fetch` method
on the MCP stdio channel — stdio being the one channel every sandbox forwards on all three
platforms. (fd 3/4 is not forwarded by the Windows AppContainer helper, and a loopback socket cannot
reach the gateway anyway, for exactly the reason `exec` relies on above.) The broker is the SSRF
boundary: `https:` only, exact host match against the approved envelope, the **resolved address**
checked — not just the hostname — against loopback / link-local / RFC 1918 / `169.254.169.254` even
for an approved host, tool-supplied `Authorization` / `Cookie` headers stripped, redirects refused
rather than followed, and a resolution failure itself refused *and* ledgered. One `tool`-class
egress row is appended before every brokered request; an append failure aborts it.

**Two residuals, stated rather than softened:** the allow-list bounds *where* a tool may send, never
*what* — an approved host may receive anything the tool can compute; and the destination check is
check-then-connect, not connect-to-checked, because Bun's `fetch` offers no connection pinning.

**Persistence is a separate, stronger consent.** `nimbus tool save` promotes a live tool to one that
survives a restart, and that is a different promise from create-time approval — it consents to "run
this in every future session, unattended". It therefore prompts through its own broker
(`toolgen.saveApprovalRequest`, never create-time's `toolgen.approvalRequest`) over the verbatim
body. Both prompts, like `exec`'s, go only to connections that declared `cli` or `ui`, and only those
can answer them (I63). The canonical artifact is then signed with a Vault-only Ed25519 seed and written to
`<configDir>/toolgen/saved/<toolId>/`, and `readVerifiedSavedTool` re-verifies that signature
**live, every time** — at boot, at registry load, and again immediately before every spawn — never
trusting an earlier pass or the cached `disabled_reason` column.

What signing adds over the hash check extensions already carry is narrow and worth stating
precisely: **hash verification trusts the database, a signature trusts only the Vault.** An attacker
with filesystem write access holds both the artifact and the DB and can rewrite them consistently;
forging the signature needs the Vault-held seed, which never touches disk or the DB. This defends
the filesystem-write attacker and claims nothing against the Vault-read one.

**Model access is a door of its own (S4, I60).** The owner's `nimbus tool run <tool-id>` (`toolgen.invoke`,
CLI-only, LAN-forbidden like every other `toolgen.*` method, absent from the Tauri allowlist) invokes a SAVED tool
through a fresh confined spawn, one `tool.invoke` audit row per call carrying neither the input nor the result, with
presence-only input validation. The conversational model reaches the same spawn path only through
`toolgen/toolgen-model-door.ts`: on the local owner's non-demo `cli`/`ui` turn (the request context carries the
owner-only approval, which `runAsk` sets from the connector-write door's decision), for a saved tool the owner listed by
exact id in `[tool_generation] model_tools` (default empty), while `[tool_generation] enabled` and the
`tool_generation` and `toolgen_model_access` lock-offs allow it. Every call is a `tool.model.invoke` action that a
person approves through `createOwnerOnlyAsk` (no delegate; `--yes`, a script and an old client decline), over a prompt
that shows the tool, the saved artifact's digest, the owner's description, the hosts the tool may send to and the hosts
that receive a credential, and the input rendered by the workflow-import renderer (escaped, unredacted; refused past
8,000 characters rather than cut). The door re-derives the offer and the digest after the answer, and the spawn is
pinned (`pinReadVerified`): bytes that do not hash to the approved digest are refused. The result goes back through
`wrapToolForLlm` (I11); the `tool.invoke` row names the approval (`approvedBy`). What the approval covers is the INPUT:
the body was approved at create and save time, and what the host returns is enveloped but not shown first.
Agent-initiated tool proposal is still a recorded **deferral**, not a gap: the model can call a tool the owner created,
saved and listed, never propose a new network-reaching tool mid-conversation, which is a materially larger trust
boundary that gets its own consent-UX pass. The model's computer-use door is described in § Computer use above.

## Overnight sub-agent fleets (`fleet/`, `nimbus fleet`)

A sequential scheduler that runs configured read-only agents on idle local hardware and stores their
briefs durably, laid out like `sync/`: `fleet-scheduler.ts` (the loop), `fleet-invoker.ts` (dispatch
of one job), `fleet-store.ts` (sole writer of the V60 tables), `fleet-synthesis-router.ts` (the
`I38` decorator), `config/fleet-toml.ts` and its folder (parsing).

**Three things it deliberately does not reuse**, each for a stated reason:

- **`AgentRunController`** is ephemeral by design — a 10-minute TTL, three concurrent runs, sixteen
  retained terminal runs — all tuned for an HTTP client polling `{runId}`. An overnight run read at
  09:00 wants the opposite of every one of those numbers, and changing them reaches into the live
  HTTP path. The fleet owns its own durability instead.
- **`SyncScheduler`** would supply timing and backoff for free, but it is load-bearing for the whole
  of `I29`'s `sync` coverage class. Adding a second, differently-classified job kind means every
  future reader holds two egress stories at once in the file where that must not be ambiguous. The
  saving is timer code; the cost is muddying a chokepoint.
- **An `agents/<name>.ts` emitter.** `D22(d)` forbids importing one outside `ipc/agents-rpc.ts` and `ipc/agents-rpc/`, so
  the invoker reaches agents through `dispatchAgentsRpc` exactly as `agent-http-invoke.ts` does.

**`await dispatchAgentsRpc(...)` awaits the *scheduling* of the work, not the work.**
`emitBriefWithSynthesis` is fire-and-forget by design — it builds and synthesises on a detached
promise and returns `{ sessionId }` in about a millisecond. That is correct for the socket client
(which waits for a `briefReady` notification) and the HTTP client (which polls), but a scheduler
looping over jobs awaiting that call would launch every configured job **concurrently**, saturating
the very CPU and GPU it exists to use gently, making the between-jobs re-probe meaningless, and
making yield-at-job-boundary unreachable because there would be no boundaries. So `fleet-invoker.ts`
returns a promise that settles on the *completion* notification, with a per-job timeout — without
which a hung synthesis would wedge the fleet until the process restarts, and the detached promise
means nothing else would notice.

**Attribution is a fact, not a claim.** The `fleet` `ClientKind` is set by the gateway's own
scheduler and is absent from `RECOGNISED`, so no socket client can declare it — the same reasoning
`http` and `chatops` already carry. Because `egress/egress-bearing-kinds.ts` is total over
`ClientKind`, adding the member did not compile until its egress status was decided.

The synthesis of an unattended run is **pinned local** unless `[fleet] allow_remote` *and* a per-run
call budget both cover it (`I38`). A frontier key configured under `[llm.remote.<vendor>]` for
interactive use grants the fleet nothing on its own. The enforcement point is a decorator over
`SynthesisRouter` guarding **both** methods — `resolveForSynthesis` withholding a remote provider is
the graceful normal path, and `generateMarkdown` refusing is the second door for a caller that
obtained a provider some other way. Rejected alternatives: `LlmRouter.setTaskPin` (router-wide, so a
background run would re-route a concurrent interactive `nimbus ask`) and `enforce_air_gap`
(gateway-wide).

**Config changes apply without a restart.** Fleet config changes, from the owner's file or a pack
layer, apply to a running gateway within about 5 seconds, including owner-only keys such as
`allow_remote`; a run in progress finishes first. `fleet/fleet-supervisor.ts` polls the layered
snapshot's version every 5 s (`FLEET_RELOAD_CHECK_MS`), re-reads `[fleet]` only when the version
moved, and rebuilds the scheduler only when the effective section changed: it retires the old
scheduler (`FleetScheduler.retire()`, which waits out an in-flight run) and builds a new one, with
its own I38 remote budget. Job state lives in the store, so a reload keeps it. A `[fleet]` that
stops parsing turns the fleet off until it is fixed. `platform/assemble/fleet-boot.ts` builds the supervisor
once per boot, and `fleet.*` IPC handlers read the supervisor's current scheduler, config and jobs;
`fleet.runNow` waits for a reload in progress before it runs.

**Jobs resolve one by one, across layers.** Each `[[fleet.job]]` is checked on its own through
`FleetJobChecker` (`config/fleet-toml/resolve-jobs.ts`), the seam the layered reader calls for every job that would be scheduled (enabled, syntactically valid, not a duplicate),
so one bad job is dropped and reported (`dropped`: name, layer, reason) while the rest run. A job
with the same name in a higher layer replaces the lower one whole; a stub (`name` plus
`enabled = false`) is a valid job that disables that name and records which lower layers it
replaces (`disabled`, with `origin.replaces`; empty means "disables nothing"). A bad `[fleet]`
table keeps the fail-whole behaviour. `enabled` is a reserved job key. `FleetRuntime` exposes
`jobs`, `origins`, `disabled` and `dropped`; `fleet.status`/`fleet.list`, `nimbus doctor`,
`diag.snapshot` (file basenames only) and `config explain` report them. No new IPC method.

`nimbus fleet digest` reports what moved between each job's newest brief and its predecessor. It
compares the deterministic `findings_json`, **never** the synthesised markdown — a rewrite differs
run to run on an unchanged index — through per-agent extractors whose map is compiler-enforced total
over the eligible set, so flipping one more agent to eligible fails the build until its extractor
exists (eleven agents were eligible at ship; `changelog`, `standup` and `oncall` have joined since). It makes **no model call at any point**, which is what keeps it outside `I38` by
construction rather than by check.

### Subject enumeration (PR 2b, shipped 2026-09-17)

A `[[fleet.job]]` names exactly one subject in config by default (`path = "src/auth"`,
`service = "checkout"`). PR 2b lets a job set `sweep = "paths" | "services" | "terms"`
instead, so the fleet rotates through every subject the index can list for that agent, a bounded
window per run, with the digest (above) reporting what moved. `sweep`, `max_subjects` (REQUIRED
when `sweep` is set, integer `1..500`, refused rather than clamped — the same posture as
`media allow-remote --limit`) and `path_prefix` (optional, case-sensitive plain prefix on the
repo-relative POSIX path, accepted only for `paths`, refused when empty) join
`JOB_RESERVED` in `config/fleet-toml/job-blocks.ts`, so they never reach an agent as a parameter. The
syntactic refusals (unknown `sweep` kind, `max_subjects`/`path_prefix` set without `sweep`, an
out-of-range or non-integer `max_subjects`, `path_prefix` on a kind that does not accept it or set
empty) live in the parser; refusals that need the agent map (an agent's own enumerator-map entry
rejecting the kind, or a job setting BOTH `sweep` and the parameter that kind would supply) live in
`fleet/fleet-sweep-support.ts`'s `fleetSweepProblem`. `loadFleet` (`platform/assemble/fleet-boot.ts`)
hands it to the loader inside `checkFleetJob`, at boot and on every reload, so a refused job is
dropped on its own and named in the log, as every other bad job is.

**The enumerator map is TOTAL over the fleet-eligible agents.** `fleet/fleet-sweep-support.ts`'s
`FLEET_SWEEP_SUPPORT` is one interface — `{ accepts: Partial<Record<SweepKind, SweepSubjectParam>>,
reason: string | null }` — rather than a union keyed by kind, because indexing a union by
`SweepKind` needs an assertion to read; the two arms are exclusive at runtime (non-empty `accepts`
with `reason: null`, or an empty `accepts` with a reason), pinned by a test over every entry. It is
`satisfies Record<EligibleAgentMethod, SweepSupport>`, the same compiler-enforced shape
`FLEET_DIGEST_EXTRACTORS` uses; `FLEET_SWEEP_SUPPORT` is total over 14 fleet-eligible agents, so a
fifteenth does not compile until someone classifies it. Three kinds exist, each a pure, synchronous,
read-only enumerator sorted with
`codeUnitCompare` (`fleet/fleet-sweep-enumerators.ts`):

| Kind | Source | Agents → param | Key |
|---|---|---|---|
| `paths` | the ownership pass's OWN `graph_entity` nodes — `source_file` (`file:<root>:<rel>`) and `directory` (`dir:<root>:<rel>`), restricted to currently-configured roots | `ownership` → `path` = absolute `path.join(root, rel)` (`rel = ""` reaches the root itself) | `paths:<external_id>` |
| `services` | the keys of `loadNimbusServiceConfigsFromConfigDir` — the SAME loader `ipc/agents-rpc.ts` resolves a `service` against | `oncall`, `changelog`, `ownership` → `service` | `services:<id>` |
| `terms` | `glossary_term` where `status = 'consolidated'` | `glossary` → `term` = `display_term` | `terms:<term_key>` |

`ownership` accepts two kinds; the job's `sweep` picks one.

**`paths` enumerates the ownership pass's own nodes, not blame rows.** An earlier draft proposed
deriving files from `git_blame_line` and synthesising every parent directory; review found that
this would emit directories the ownership pass never wrote a node for — each one a brief whose
only content is `ownership.ts`'s "resolved to a configured root but has no ownership node" gap.
The pass's own `source_file`/`directory` entities are exactly what the agent can answer, are
distinct by construction (no parent-directory dedup step exists to get wrong), and carry root and
relative path in the external id, which the enumerator reuses VERBATIM as the key — normalising it
(e.g. lower-casing a Windows drive letter) would make the key disagree with the node it names.
Passing the ABSOLUTE `path.join(root, rel)` lets `resolveOwnershipPath` resolve against exactly
one root even when two roots contain the same relative path, and the root node (`rel = ""`)
reaches its `matchRootItself` arm.

**No agent that asks teammates can be swept.** A sweep stays on this machine: it would ask them about
every subject, under the owner's identity. `ghost` and `conflicts` report on nothing else, so a sweep
of them could only be empty; a fourth kind, `symbols`, existed for these two until 2026-12-29 and is
now refused with that reason (`sweepKindProblem` in `config/fleet-toml/job-blocks.ts`). A job that
names one `file` asks teammates as the command does. A test holds the map to the handlers that ask
(`ASKS_TEAMMATES` in `egress/agent-brief-egress.ts`).

**Not sweepable either, with the reason recorded in the map rather than a `Set` exclusion:** `why` (needs
a line; a file-level sweep is not what it briefs), `expert` (a free-text topic has no corpus to
enumerate), `impact`/`catchup` (their `service` is a CONNECTOR id, not a `ServiceConfig` id),
`decisions` (`--service` is a normalised repo/ticket-key NAME match, not a `ServiceConfig` id),
`standup`/`huddle` (no subject parameter), and `janitor` (`resourceRef` is free text probed for
mentions; the index holds no resource inventory, so a list would be INVENTED rather than
enumerated).

**Data model — migration V63.** `fleet_brief` gains `subject_key TEXT NOT NULL`; SQLite cannot add
a `NOT NULL` column without a default, and a default would write a placeholder into history, so
V63 rebuilds the table inside the migration transaction (create `fleet_brief_v63` with the column,
`INSERT … SELECT` with `subject_key = job_id`, drop, rename — a config-named job's subject IS the
job, so its history reads as one subject unchanged), re-creating `run_id … ON DELETE CASCADE`
(a rebuild is where that silently disappears) and its indexes (`idx_fleet_brief_job` becomes
`(job_id, subject_key, created_at DESC)`; `idx_fleet_brief_subject (subject_key, created_at DESC)`
is added so `fleet.briefs --subject` without `--job` — a legitimate cross-job question, since two
jobs can sweep the same subject — is not a table scan). `fleet_job_state` gains nullable
`sweep_kind`/`sweep_cursor` (the last PROCESSED subject key)/`sweep_subjects_total` (size at the
last enumeration)/`sweep_empty_reason`. `fleet_run` gains `subjects_in_scope`/`subjects_attempted`/
`subjects_completed` (`NOT NULL DEFAULT 0`) — a config-named job counts as ONE subject in all
three, so the completed/attempted ratio means the same thing whatever mix of job kinds a run
carried. `CURRENT_SCHEMA_VERSION` → 63.

**The cursor is a key, not an ordinal** — an ordinal shifts when a subject is added or deleted and
would silently skip or repeat one. `fleet/fleet-sweep-window.ts`'s `selectSweepWindow` takes the
first key strictly greater than the cursor, wrapping to the start, up to `max_subjects` distinct
keys, taken whole and once (never padded by wrapping onto keys already in the window). A cursor
whose recorded `sweep_kind` differs from the job's configured kind is treated as absent. Sweep
state is written only by two `FleetStore` methods — `recordSweepEnumeration`/`advanceSweepCursor`
— never by `recordJobSuccess`/`recordJobFailure`, which already use an explicit column list on
`ON CONFLICT … DO UPDATE SET` and so cannot clobber the cursor.

**Scheduler.** `execute`'s job loop and `isJobDue` are unchanged; the branch is at the call site —
a sweep job goes through `fleet-scheduler/job-walk.ts`'s `runSweepJob` instead of `runOneJob`. It enumerates
(a throw counts as zero subjects and backs off the job normally), records an accurately-empty
enumeration as a success rather than a failure, selects the window from the cursor, and re-checks
host admission before EVERY subject except the run's first unit of work — the exemption keys on
ONE tally counter shared across config-named jobs (one unit each) and sweep subjects, so admission
is re-checked at every unit boundary regardless of job kind. A refusal mid-window yields (the same
`close("yielded")` `execute` already returns between jobs) without recording success, so the job
resumes from the cursor on the next tick; `--force` skips the check as today. The cursor advances
after EACH subject, success or failure, so one broken subject cannot pin the rotation; the window
succeeds (`recordJobSuccess`) once at least one subject does. The I38 budget is still `reset()`
once per run and spent across every subject in it — many subjects per run make budget exhaustion
the NORMAL case rather than the exception, which is why the per-brief `fleetRemoteWithheld`
disclosure is load-bearing here.

**Digest and CLI/IPC.** `nimbus fleet digest` groups a sweep job into ONE section — a coverage line
(`<agent> · swept <n> of <total> subjects this window · full rotation ≈ <k> runs ≈ <d> days ·
retention <r> days`, with an explicit disclosure when the rotation estimate exceeds retention: a
subject's predecessor would expire before it is revisited, so the sweep cannot report movement for
it), moved subjects rendered in full, an unchanged count, a first-observation count (the first 10
keys in Markdown, all of them in JSON), and `not summarizable`/`agent changed` listed individually;
`no brief in window` is computed at JOB level only for a sweep, since it is expected under
rotation. Config-named jobs render byte-identically to before this PR (a golden test), because a
config-named job is a job with one subject — one code path through the same pairing query,
`briefPairForSubject`. The JSON result gains one additive top-level key, `sweeps`, rather than
widening `FleetJobDigest` (whose non-optional fields are 2a's "no holes" guarantee, which a
sweep-level record cannot honour). `fleet.list`/`nimbus fleet list` gain a `sweep` field per job
(kind, cap, prefix, subjects total, cursor, empty reason, and the rotation-vs-retention flag,
printed as a WARNING in human output); `fleet.briefs`/`nimbus fleet briefs` gain `subjectKey` and a
`--subject <key>` filter. No new IPC method — both were already routed, so there is no new routing
entry to prove; `fleet.*` stays LAN-forbidden, and only `fleet.briefs`/`fleet.show` are on the Tauri allowlist.

**Rejected architectures (spec § 9).** Virtual jobs expanded at config load (one job per subject,
e.g. `bus-factor#src/auth.ts`) were rejected because config stops being the SSoT for what a job
*is*, `fleet_job_state` rows multiply into the thousands, subject churn needs reconciliation, and
each subject would get its own interval, which makes "rotate through all" a non-concept. A separate
sweep runner beside the scheduler was rejected because it would duplicate admission, the I38 budget
reset, run accounting and single-flight — two components doing one job is how PR 1's budget defect
happened (the invoker spent against a different instance than the row read).

**Stated bounds (spec § 10), unchanged by any later PR.** Rotation vs. retention cannot be refused
at load, because the subject total is unknown until enumeration — it is disclosed on the run
surface and the digest instead. Coverage is eventual, not prioritised: a risky file waits its turn
in a rotation. `paths` covers only what the ownership pass emitted — git-aware roots, and only the
files/directories it wrote a node for. `services` covers configured services only, never
one a connector merely mentions. A subject deleted mid-rotation simply stops appearing and its old
briefs age out under retention; a renamed file is a new subject. `negotiate` stays `deferred`, and
enumeration is now the SETTLED reason rather than an open question: no sweep enumerator returns
person-shaped subjects, and turning "the owner built one dossier" into "the machine builds a
dossier on every indexed person, nightly, unattended" has no consent surface today. No new
invariant, no static rule, no new egress class, no HITL action type; D28 and I38 are unchanged.

## Bring-your-own-frontier-model routing (`llm/`)

S2 also made the `model` egress class live rather than latent. `packages/gateway/src/llm/` carries
four cloud adapters — Anthropic, OpenAI, Gemini and xAI — each behind a default-off per-vendor
`[llm.remote.<vendor>] enabled` opt-in with its key read from the **Vault and never the
environment**. See [Model Router](./local-models-and-watchers.md#model-router-local-llm) for how a route is selected, and
`I29`'s `model` coverage class for how every non-local call is ledgered before it is made.
