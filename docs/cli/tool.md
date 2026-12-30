# Generated tools

Small tools a model writes for one task, how you review them, and what they may reach. Part of the [Nimbus CLI reference](../cli-reference.md), which lists every command, the flags they share, the exit codes and the environment variables.

## `nimbus tool`

Register, list and revoke owner-approved, session-ephemeral generated tools — model-authored code
that runs sandboxed and can reach only the hosts and credentials the owner explicitly approved.
Invariant **I39**.

**Drafting shipped as PR 2 of 3 of the runtime-tool-generation slice.** `nimbus tool create` now
drafts a real tool body instead of refusing: it grounds a prompt on API endpoints already indexed
from OpenAPI specifications under `[[filesystem.roots]]`, asks a model for the tool's JavaScript
body AND its input schema in one structured reply, runs a four-rung validation ladder — the reply
is JSON; the schema fits the restricted input-schema subset; the body parses as valid JavaScript;
the body contains no construct the sandbox would refuse — with exactly ONE bounded redraft on
failure, and only then prompts the owner to approve the verbatim body, the drafted parameters, and
the grounding provenance. `ERR_TOOLGEN_DRAFT_NOT_IMPLEMENTED` is gone. Design:
[`architecture.md` § Runtime tool generation](../architecture/local-compute.md#runtime-tool-generation-toolgen-nimbus-tool).

**Persistence shipped as PR 3 of 3 (invariant I40, schema V61).** `nimbus tool save <tool-id>`
promotes a live, session-only generated tool to a DURABLE one: the artifact is signed with a
Vault-held Ed25519 key, written to `<configDir>/toolgen/saved/<tool-id>/`, rowed in
`generated_tool`, verified again at every boot and — where an invoke path exists — again at spawn.
It is the first STANDING approval in this codebase, so it prompts separately from `create` and over
a separate broker: approving a save consents to "run this in every future session, unattended",
which the create-time approval never covered. `nimbus tool revoke` is its withdrawal path and drops
the row, the `saved/` directory, the registry entry, the ephemeral script and the Vault credential
together. Design:
[`architecture.md` § Runtime tool generation](../architecture/local-compute.md#runtime-tool-generation-toolgen-nimbus-tool).

**Invocation shipped in a follow-up.** `nimbus tool run <tool-id> [--input <json>] [--json]` calls
a SAVED tool through the new `toolgen.invoke` IPC method — CLI-only and LAN-forbidden like every
other `toolgen.*` method, and absent from the Tauri allowlist. It runs the saved artifact's real,
signature-verified body in a fresh confined spawn and returns the result. See below for its full
contract. An ephemeral (created-but-not-saved) tool is not invocable at all.

**The model can call a saved tool you list (S4, I60).** Add the tool's id to
`[tool_generation] model_tools` and the conversational model is offered it on your own `nimbus ask`
(or desktop) turn, never on a ChatOps, HTTP, MCP-agent, fleet, demo or `--at` turn. A turn the
local model answers (`[llm] prefer_local = true`) is offered no tools at all, so it cannot call one:

```toml
[tool_generation]
enabled     = true
model_tools = ["tg_weather_lookup"]   # exact saved tool ids; DEFAULT [] (none offered)
```

Every call the model makes asks you first, at the terminal (or desktop window) that asked the
question: the prompt names the tool, the saved artifact's digest, its description, every host it
may send to and every host that receives a credential, and the exact input with every control,
bidi and zero-width character shown escaped (nothing redacted). Only a person's answer counts:
`--yes`, a script and an old client decline, and no delegate is ever asked. A tool re-saved while
the prompt is open does not run. Your org policy can switch it off with
`[policy.capabilities.ai_v2] toolgen_model_access = false`. Bounds: you approve the input, not the
tool's behaviour; what the host returns goes to the model (and to its remote vendor) enveloped,
without being shown to you first; one prompt per call.

**Not shipped:** agent-initiated tool proposal (`allow_agent_initiated` + `allowed_hosts`).

**`[tool_generation] drafting` controls which model may author a tool body — DEFAULT `"local"`:**

```toml
[tool_generation]
enabled                = true    # DEFAULT false
drafting                = "local" # "off" | "local" | "allow-remote" — DEFAULT "local"
max_tools_per_session   = 3
max_requests_per_tool   = 50
request_timeout_ms      = 10000
```

- **`"off"`** — drafting always refuses (`ERR_TOOLGEN_NO_DRAFT_MODEL`); the rest of the substrate
  (gate, sandbox, broker) is unaffected.
- **`"local"`** (the default) — only a provider whose `isLocal` is `true` (I34, derived from its
  resolved base URL, never a vendor id) may draft. **Configuring a `[llm.remote.<vendor>]` key for
  `nimbus ask` grants drafting nothing on its own** — a frontier key already working for
  interactive use does not widen what `nimbus tool create` may do; the owner must opt in
  per-capability by setting `drafting` itself. Mirrors `[agents] synthesis` (I31) and `[fleet]
  allow_remote` (I38): a grant WIDENS what may happen and never redirects a call that would
  otherwise stay local.
- **`"allow-remote"`** — permits a remote draft but does not force one: it asks the router for the
  `"reasoning"` task with no `preferLocal` override, so it DEFERS to the owner's own `[llm]
  prefer_local` preference exactly as any other unoverridden call would — a local model already
  registered still drafts locally under `"allow-remote"` unless `prefer_local = false` (or no local
  route exists at all).

**What a remote draft actually sends, when `"allow-remote"` picks a remote provider:** the owner's
tool description, the normalised host list, the names (never values) of hosts that will carry a
credential, and the grounding block — the indexed endpoints' method, path, `operationId` and
summary drawn from this machine's own private index. It never sends a credential value: the
drafting function is never even handed one (spec § 9.1). The call rides the existing `model` I29
egress class (`egressMethod: "toolgen.draft"`) like any other remote generate, so a non-zero
`nimbus prove` window discloses it.

**Grounding.** The prompt is grounded on `api_endpoint` items already indexed from OpenAPI
specifications under `[[filesystem.roots]]`, via the local index's ranked search — hybrid
(BM25 + vector) where semantic search is available, lexical-only otherwise. **The index read itself
is local, but the query embedding is not automatically:** the description is embedded through
whatever `[embedding]` is configured with, so on a remote-embedder install the grounding search
sends the tool description to that embedding vendor. That request is ledgered `model`-class like
any other remote embed, so a `nimbus prove` window discloses it. With a local embedder — the
default — nothing leaves the machine. `drafting = "off"`, and a machine with no eligible drafting
route, refuse BEFORE the grounding search runs, so neither reaches the embedder at all. When
nothing matches, the model
drafts from the description and standard REST conventions alone, and the approval prompt says so
rather than leaving the owner to assume the draft was grounded:

```text
Register the generated tool "generated_<id>"?

  description: fetch the weather

async function __invoke(args) { ... }

  parameters:       city: string (required), units: string?
  grounding:        3 indexed endpoint(s) from open-meteo

  hosts:            api.example.com
  credential hosts: none

  note: an approved host may receive anything this tool can compute. The host list bounds
        WHERE it may send, never WHAT.
```

When nothing was indexed, the `grounding:` line instead reads `no indexed API specification
matched — drafted from the description alone`.

**The pre-consent confinement probe.** The gate proves the sandbox can confine a candidate tool
(`toolgen-confinement.ts`'s `assertToolConfinement`) BEFORE the owner is ever prompted — even after
a draft succeeds. It writes a sentinel file outside every path the tool's manifest grants, verifies
it can read that file itself, then spawns a nine-line inline `-e` script under the tool's real
policy and requires it to FAIL to read the same path. Parent can, child cannot: therefore the
sandbox confined it. Any read failure counts, because the three platforms deny by three different
mechanisms — `ENOENT` on Linux (bwrap's `--tmpfs /tmp` masks the file out of existence), `EPERM` on
macOS under `(deny default)`, an ACL denial on Windows, where the AppContainer holds no ACE for that
path.

Both halves of that were different, and wrong, until 2026-09-10, and the command did not work on
ANY platform:

- It spawned a diagnostic script from `@nimbus-dev/sdk/testing` as a bare file entry point
  (`bun <probe> --probe=fs-denied`), which cannot start under a restrictive manifest inside the
  Windows AppContainer (`CouldntReadCurrentDirectory` — the measured dead end `toolgen-client.ts`
  already works around for the tool's own post-approval launch, via an `-e` stub). Moving the probe
  inline removes the file entry point AND the `node_modules/` path no manifest grants read to.
- It read a "known-protected system path" (`/etc/passwd`, `C:\Windows\System32\config\SAM`), which
  is not a measurement of THIS sandbox on POSIX: `bwrap` `--ro-bind`s `/etc` unconditionally and the
  macOS profile grants `(subpath "/private/etc")`, so a perfectly confined child read
  `/etc/passwd` happily and the probe reported "unconfined". Every `nimbus tool create` on Linux and
  macOS refused with `ERR_TOOLGEN_CONFINEMENT_FAILED` before the owner was prompted.

This was invisible because nothing ever ran the default probe — the unit tests inject `spawnProbe`,
and the integration suite injected its own inline copy. Both now drive the real one. Verified: the
toolgen integration suite passes on Windows against a real `nimbus-sandbox-helper.exe`, and on Linux
against real `bwrap` 0.11.1, where the same two cases failed before the change. macOS is
unverified on hardware here; the sentinel shape is the one
`test/integration/platform/sandbox/sandbox-wrapper-spawn.test.ts`'s "refuses a path the policy does
not grant" case already uses and passes with on that platform's CI leg.

**What `max_tools_per_session` actually bounds from the CLI.** Every `nimbus tool` invocation
shares one fixed session id (`cli`), so `nimbus tool list` run from a fresh process can find a tool
a previous `nimbus tool create` invocation just registered — a random id per invocation would make
that impossible, since each command is its own short-lived process. The tradeoff: for
CLI-originated tools, `max_tools_per_session` is not a per-command limit at all — it is a single
budget of `max_tools_per_session` LIVE generated tools shared by every `nimbus tool create` call
this gateway process serves, for as long as that process runs (the registry is in-memory only and
resets on a gateway restart). A real agent conversation does not share this bound: it mints a fresh
session id per conversation via `agentRequestContext`, so its budget really is per-conversation.

```bash
nimbus tool create --description "fetch the weather" --host api.example.com
nimbus tool create --description "post to my tracker" --host api.example.com \
  --host files.example.com --credential api.example.com=sk_live_...
nimbus tool list
nimbus tool list --json
nimbus tool save 3fa85f64-5717-4562-b3fc-2c963f66afa6
nimbus tool run 3fa85f64-5717-4562-b3fc-2c963f66afa6 --input '{"city":"Berlin"}'
nimbus tool run 3fa85f64-5717-4562-b3fc-2c963f66afa6 --input '{"city":"Berlin"}' --json
nimbus tool revoke 3fa85f64-5717-4562-b3fc-2c963f66afa6
nimbus tool credential set 3fa85f64-5717-4562-b3fc-2c963f66afa6 api.example.com --bearer sk_live_...
```

A tool id is a raw `randomUUID()` value (`ToolgenGateDeps.newId`) — there is no `tg_`-style prefix.

| Subcommand | Meaning |
| --- | --- |
| `create --description <text> --host <h>...` | Register a tool. `--host` is repeatable and at least one is required. `--credential <host>=<token>` is repeatable and bearer-only from the CLI; naming a host not also passed to `--host` is refused before anything is sent to the gateway. |
| `list [--json]` | Live tools from this CLI's own session, UNION every SAVED tool regardless of session — including a saved tool that failed verification, which is listed with its `disabledReason` rather than silently omitted. Never a credential value, only the host names a credential is bound for. |
| `save <tool-id>` | Promotes a live tool to a DURABLE one (I40): signs the artifact with a Vault-held Ed25519 key, writes `saved/<tool-id>/`, rows it in `generated_tool`. Prompts SEPARATELY from `create`, over its own broker — approving a save is a STANDING approval ("runs in every future session, unattended"), not the create-time one reused. Refuses a tool that is not live in this session. Saving the exact bytes twice is a no-op (`already_saved`); re-saving bytes whose row is disabled but whose digest still matches is a `repaired`, with no fresh prompt. |
| `run <tool-id> [--input <json>] [--json]` | Invokes a SAVED tool — `create` alone is not enough; the tool has to have gone through `save` first. `--input` is a JSON object of the tool's arguments, validated CLIENT-SIDE before anything is sent to the gateway: it must parse as JSON and be an object, or the CLI refuses before opening a connection. Omitted `--input` defaults to `{}`. No approval prompt: the STANDING approval already obtained at `save` time covers every future invocation, unattended, which is the whole point of persisting a tool — see `save`'s own row. Headless-capable, unlike `create`/`save`: nothing here needs a TTY. |
| `revoke <tool-id>` | The WITHDRAWAL PATH, and the one the save prompt names. Ends the tool's child process, evicts it from the registry's saved set, deletes its `generated_tool` row and its `saved/<tool-id>` directory, deletes its approved ephemeral script, and deletes every Vault credential bound to it — one call, all of it, so a revoked tool does not come back at the next boot. Idempotent, and works whether the tool is saved-only, ephemeral-only, or both. The reserved id `signing` is refused (`ERR_TOOLGEN_TOOL_ID_RESERVED`): its Vault prefix is the artifact-signing keypair's. |
| `credential set <tool-id> <host> (--bearer <token> \| --header <name> <value> \| --basic <user> <pass>)` | Binds a credential to a host the tool was ALREADY approved to reach. This is the recovery path for a SAVED tool after a restart: a saved tool's approval persists, its per-host secret never does (the boot/shutdown sweep is total), so a saved tool needing a credential re-acquires it here. `credentialHosts` is part of the signed artifact and is never widened — a host outside it is refused with `ERR_TOOLGEN_CREDENTIAL_HOST_UNKNOWN`. All three schemes work. |

**`--credential <host>=<token>` is now transmitted and binds a BEARER credential per host, at
create time.** `create`'s `--credential <host>=<token>` is parsed and checked client-side (host
membership, non-empty value), sent to the gateway on `toolgen.create`'s `credentials` field, and
bound into a per-host Vault entry (`toolgen.<toolId>.<hostSlug>`) before the owner is prompted — the
approval prompt's `credential hosts:` line names every host that actually got a binding, so a
dropped or malformed entry is visible there rather than silently absent. The broker attaches it as
an `Authorization: Bearer <token>` header on every brokered request to that host, and a credential
value never reaches the drafting prompt or the approval prompt (spec § 9.1) — only the host name
does.

**All three credential schemes are now reachable, via `nimbus tool credential set`.** `nimbus tool
create --credential <host>=<token>` still only ever constructs a `bearer` binding — there is no
create-time flag for the other two — but `credential set` parses `--bearer`, `--header <name>
<value>` and `--basic <user> <pass>`, sends the narrowed binding on `toolgen.credentialSet`, and the
gateway writes it to the per-host Vault entry. (Through PR 2 this subcommand always refused, and
`header`/`basic` were reachable from no user-facing path at all; both statements are now out of
date.)

**A credential can be supplied AFTER create — but only for a host that was already approved.** The
earlier "credentials are supplied at create time, never after" framing described PR 2 and no longer
holds: a SAVED tool's approval survives a restart while its per-host secret deliberately does not
(the boot/shutdown Vault sweep is total), so a saved tool that needs a credential has to be able to
get one again, and `credential set` is that path. What has NOT changed is the part that carries the
security weight: `credentialHosts` sits inside the signed, owner-approved artifact, and
`credential set` never widens it — a host outside that signed list is refused
(`ERR_TOOLGEN_CREDENTIAL_HOST_UNKNOWN`), so a standing approval can never quietly come to cover a
recipient the owner did not consent to. Binding a secret for an already-approved host is not the
same act as approving a new host, and only the second one is what the gate exists to prevent.

**The approval prompt shows the tool's VERBATIM body, its drafted parameters, its grounding
provenance, its host list and its credential host list — never a digest and never a credential
value.** The human approving it is the entire security boundary for this capability, the same
posture `nimbus exec`'s prompt takes for a script body.

**Refuse in a non-TTY, always.** `nimbus tool create` needs an interactive terminal to show that
prompt; run it from a script or a pipe and it refuses immediately, before opening a gateway
connection, rather than treating a piped `y` as approval of code it never showed anyone:

```text
$ echo y | nimbus tool create --description d --host api.example.com
nimbus tool create needs an interactive terminal for owner approval
There is no headless path: toolgen.create is LAN-forbidden and local-only.
```

The check needs stdin **and** stdout to be terminals. It is the one rule every person-only approval
follows (OR-P2-NOTTY); see [Owner approvals with no terminal](./egress-and-audit.md#owner-approvals-with-no-terminal).

Like `nimbus exec`'s, the prompts of `create` and `save` go only to the command line and the desktop
app, and only those can answer them: a program that asks the gateway for a tool on another kind of
connection can neither see the prompt nor approve it (I63). The desktop app does not show them yet, so
you answer at the terminal. A waiting `create` or `save` shows every prompt of its kind, also one that
another local program raised: read the code each time.

`toolgen.*` is LAN-forbidden in its entirety (`create` is RCE-class by definition, and
`approvalRespond` is the local owner answering a prompt no peer may answer for them) and absent
from the Tauri allowlist (I7).

**Exit codes for `create`.**

| Code | Meaning |
| --- | --- |
| `0` | The tool was registered. |
| `1` | The owner denied the approval prompt or let it time out. |
| `2` | Refused before consent — disabled by config or org policy, a bad argument, non-TTY stdin, the session's tool budget spent, drafting failed the validation ladder twice (`ERR_TOOLGEN_DRAFT_INVALID`) or found no eligible model (`ERR_TOOLGEN_NO_DRAFT_MODEL`), or sandbox confinement failed (`ERR_TOOLGEN_CONFINEMENT_FAILED`). |

On `ERR_TOOLGEN_DRAFT_INVALID`, and only when the route that produced the failing draft was LOCAL,
the CLI adds a hint: configure a larger local model (`[llm] min_reasoning_params`) or set
`[tool_generation] drafting = "allow-remote"`. It is withheld when the failing route was remote —
suggesting a bigger local model to someone already on a frontier model is noise, not help.

**`nimbus tool run` — invoking a saved tool.** `--input`'s object is checked for the right SHAPE,
never full JSON Schema conformance: every key the tool's drafted `inputSchema` marks `required` must
be present, and that is the entire check — a `required: number` field holding a string is not
caught here, nor is anything about `properties` the drafted schema does not mark required. The tool
body itself is what actually consumes the value, so a type mismatch surfaces as a normal tool
failure (`status: "failed"`), not a refusal.

`toolgen.invoke` (`{ toolId, input? }`) returns one of three shapes, exactly:

```text
{ status: "executed", toolId, result, durationMs }
{ status: "failed",   toolId, error,  durationMs }
{ status: "refused",  toolId, code,   reason? }
```

Without `--json`, stdout carries only the result (a string bare, anything else pretty-printed, and
`(no output)` for none) and the duration goes to **stderr** — `nimbus: completed in <n> ms`, or
`nimbus: failed after <n> ms` beneath a failure's error — so piping stdout still yields exactly the
tool's output. With `--json`, a successful run prints the JSON result and nothing else, duration
included.

**Nothing about the call is recorded except that it happened.** At most one `audit_log` row is
written per invocation — never two, and if that single append fails the invocation fails with it
rather than returning an outcome, which can leave zero rows for a tool that ran —
(`action_type: "tool.invoke"`, `hitl_status: "not_required"` — the STANDING
approval obtained at `save` time, not a fresh one per call), and its payload carries the outcome,
the tool id, the duration, and — on a refusal or failure — the code/error text. It carries neither
the `--input` object nor the tool's `result`: the projection type the row is built from has no
member for either, so adding one is a compile error, not a discipline someone has to remember.
**One honest bound, stated rather than left implicit:** a tool's `error` text is free text the TOOL
itself composes, capped at 512 Unicode code points before it is written to the row — a tool that
echoes its own input back into its error message can put that fragment in the row. The cap bounds
the exposure; it does not eliminate it. The full, uncapped error still reaches the caller on the
returned outcome, which is where an operator actually reads it — the cap applies only to the copy
written to disk.

**Exit codes for `run`.**

| Code | Meaning |
| --- | --- |
| `0` | `status: "executed"` — the tool ran and returned its result. |
| `1` | `status: "failed"` — the tool ran and threw. This code means the tool EXECUTED; nothing that refuses before a spawn lands here. |
| `2` | `status: "refused"` — refused before any spawn: the capability is off (config or org policy), the tool id does not name a SAVED tool (`ERR_TOOLGEN_NOT_SAVED` — includes a tool that was only ever `create`d, never `save`d; when a saved row exists but was skipped at load, the refusal's reason names its `disabledReason`), the input failed the gateway's own required-key check, the platform sandbox cannot confine the tool on this machine (`ERR_TOOLGEN_SANDBOX_DEGRADED` — e.g. the Windows helper is missing; the same code `tool create` refuses with, and asked before spawning so it is never recorded as a run that failed), or the saved artifact's signature no longer verifies (`ERR_TOOLGEN_SIGNATURE_INVALID` — tampered or corrupted since `save`). A `--input` that fails the CLIENT-SIDE JSON/object check exits `2` too: it is a usage error refused before the gateway is dialed at all, so it shares the code every other usage error gets rather than `1`, which would claim the tool ran. |

**Org lockoff.** A signed `nimbus.policy.toml` can disable it fleet-wide:

```toml
[policy.capabilities.ai_v2]
tool_generation = false
```

Only `false` carries meaning, matching `nimbus exec`'s and `nimbus fleet`'s lockoffs.
