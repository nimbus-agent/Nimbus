# A share consent someone can answer, and incident proposals without storing

## Why

`nimbus share create` has never worked from a terminal. `share.create` asks the owner through
`shareConsent`, which broadcasts `share.approvalRequest` and waits up to 120 s
(`OWNER_PROMPT_TIMEOUT_MS`) for `share.approvalRespond`. Nothing listens for that broadcast: neither
the CLI nor the desktop app shows a prompt. The CLI's own call gives up first, on its 30 s default
request timeout, while the request stays pending on the Gateway for another 90 s.
`nimbus share approve <id>` exists, but the id only ever appears in the broadcast nobody reads.
`nimbus share forward` (`federation.shareForward`) asks through the same broker and fails the same
way.

More defects sit on the same path:

1. **Anyone can answer.** `share.*` has no connection-kind check, so any local connection, an outside
   agent (`mcp`) included, can call `share.approvalRespond` and approve a share, or `share.prune`
   and delete stored ones.
2. **Everyone sees the preview.** The broadcast carries the redacted share preview, and it is written
   to every connected session, outside agents included, though only the CLI could ever answer it.
3. **The prompt never says where the share goes.** The request carries only the sink's type
   (`file`, `http`, `peer`), never the file path or peer, and the file sink writes to any absolute
   path.
4. **A request outlives its caller.** When the connection that called `share.create` closes, its
   request stays pending and can still be approved, and the share is then signed and written.
5. **`--out` lands in the Gateway's directory.** The CLI sends `--out` as typed, and the Gateway
   resolves a relative path against its own working directory.

Separately, the VS Code extension wants to list an incident's remediation proposals.
`incident.proposals` runs `syncProposals` on every listing: it inserts derived proposals and also
updates existing rows (expires, supersedes, fails or releases stale ones). So even an editor read
writes to the Gateway, and the editor does not call it today.

## Owner rulings (2026-12-21)

- **Who may answer a share request:** `cli` and `ui` may answer any share request. `editor` may answer
  only a request raised by **its own connection**: a named exception to I63, and the first that lets
  the editor approve anything (I63 already lets it label sessions and offers its turns the audit tool).
  No other kind may answer.
- **Proposals without storing:** `incident.proposals` takes `store: false`, not a new method.

## Goals

- `nimbus share create` and `nimbus share forward` prompt in the terminal that ran them, and the share
  succeeds when the owner approves within 120 s.
- A share request reaches only the connection that raised it (or, with no known origin, the CLI
  sessions), and names where the share will go.
- `share.approvalRespond` enforces the ruling above.
- A request whose caller disconnects is denied at once.
- A relative `--out` means the caller's directory.
- `incident.proposals { id, store: false }` derives and returns proposals and writes nothing.

## Non-goals

- The editor's share surface and the client release that types these methods. They follow this PR,
  in their own repositories.
- The same broadcast-to-everyone pattern on `exec.*`, `toolgen.*` and `computer.*` brokers, and a kind
  gate on `federation.shareForward` itself. Follow-ups, not changed here.
- Proof of a connection's kind. Kinds are self-declared on the user-only socket (I63); a local
  process that declares `cli` is trusted as the CLI. Unchanged.
- Any change to `share.list`, `share.inbox`, `share.get`, `share.verify`, `share.pubkey` and
  `share.replay`.

## Design

### 1. Which kinds may call which share method

One table per decision in `packages/gateway/src/ipc/_lib/owner-kinds.ts`, each
`Readonly<Record<ClientKind, …>>` and total over `ClientKind` like the others:

| Kind | `SHARE_CREATE_BY_KIND` | `SHARE_ANSWER_BY_KIND` | `share.prune` |
| --- | --- | --- | --- |
| `cli`, `ui` | `true` | `"any"` | `OWNER_WRITE_BY_KIND` (yes) |
| `editor` | `true` | `"own"` | no |
| every other kind | `false` | `"none"` | no |

`share.prune` reuses `OWNER_WRITE_BY_KIND`: it deletes stored shares, an owner write.

A refused call gets `-32000` with `ERR_SHARE_FORBIDDEN_CLIENT: …`, the code and shape the other
`ERR_*_FORBIDDEN_CLIENT` refusals use. `share.create` is refused before anything is collected. My
call: refusing `share.create` to the kinds that may not answer follows from the ruling, because the
share could otherwise only wait out its 120 s. Nothing in the repository calls it from another kind.

`tryDispatchShareRpc` passes `{ clientId, kind }` for the caller into `dispatchShareRpc`, as
`tryDispatchEgressRpc` passes `clientId`. A connection that never declared its kind is `unknown`, and
is refused. Tests that call these methods over IPC declare `cli` first.

### 2. The request names its destination

`ShareApprovalInput` gains `destination`: the absolute file path for a file sink (or `null` when
there is no `--out`, so nothing is written), the configured endpoint's host for `http`, and the peer
id for `peer` or a forward. The prompt shows it, so the owner approves a place as well as content.

### 3. Who receives the request

`ConsentBroker` gains `requestVerdictFrom(input, ttlMs, origin)`, where `origin` is
`{ clientId, kind }` or `undefined`. The pending entry keeps it. `request` and `requestVerdict` are
unchanged, so the other brokers are untouched.

The share broker is wired with an `origin`-aware send instead of `ipc.broadcast`:

- **with an origin,** the request goes to that connection alone (`ipc.notify(clientId, …)`): the
  terminal or editor that is waiting on it;
- **without one** (a caller with no IPC connection), it goes to every `cli` session through a new
  optional `IPCServer.notifyKind(kind, …)` over the server's existing `notifyClientsOfKind`.

`ui` connections never receive it: the desktop app can neither show nor answer it (its bridge does not
allow `share.approvalRespond`). Since only the caller receives its request, another terminal cannot
prompt for, or answer, it by accident. A `cli` may still answer any request by id
(`nimbus share approve <id>`, used when the creating terminal is not interactive, below).

`federation.shareForward` has no origin: `tryDispatchFederationRpc` is not handed the caller's
`clientId`, and threading it through the federation dispatcher is out of scope. A forward's request
therefore goes to every `cli` session, `nimbus share forward` answers it as its own, and an editor can
never answer it, since a request with no origin is never the editor's.

### 4. Who may answer

`ConsentBroker` gains `respondIf(requestId, approved, mayAnswer)`. It returns `true` and settles the
request only when the entry exists and `mayAnswer(origin)` holds; otherwise it returns `false` and
leaves the request pending. `respond` is unchanged.

The share handler's predicate is `SHARE_ANSWER_BY_KIND[caller.kind]`:

- `"any"`: true;
- `"own"`: true only when `origin?.clientId === caller.clientId`, so a request with no origin is never
  the editor's;
- `"none"`: the call is refused with `ERR_SHARE_FORBIDDEN_CLIENT` before the broker is asked.

An editor answering a request that is not its own gets `{ matched: false }`, the same as for an id
that does not exist, so it learns nothing about other requests.

### 5. A request dies with its caller

`ConsentBroker` gains `denyFrom(clientId)`: every pending request whose origin is that connection is
settled as `denied`. `platform/assemble.ts`'s `onClientDisconnected` calls
`shareConsent.denyFrom(clientId)`, as it already releases the computer-use brokers.

### 6. The CLI prompts

`nimbus share create` and `nimbus share forward` register a `share.approvalRequest` handler before
their call, and make the call with the interactive request budget
(`INTERACTIVE_RPC_TIMEOUT_MS`, longer than the Gateway's 120 s). They follow `exec.ts`'s structure:
an injected deps seam, with `ShareIpc` unchanged for the other subcommands.

The handler answers only a request that matches its own call: for `share create`, the same
`sessionId` and `kind`; for `share forward`, whose request goes to every `cli` session, the same
`contentHash`, which `ShareApprovalInput` gains for a forward. For `share create` this is a sanity
check, since the Gateway sends that request only to its caller. For `share forward` it is what keeps a
second terminal from answering the first one's forward. Requests are answered one at a time, so two
prompts never share the terminal. The prompt shows, each field validated and stripped of control
characters:

- the kind, the session id and the destination;
- the redaction categories that matched (`secrets`, `emails`, … and `caller` for `--redact`), which
  are fixed labels;
- the redacted preview as indented JSON, cut to 2,000 characters with a note saying so.

Only an explicit yes approves (`isExplicitApproval`); anything else is a denial. When stdin is not a
terminal, the command does not prompt. It prints the request id and
`approve it with: nimbus share approve <id>` to stderr and keeps waiting, so another terminal can
answer.

### 7. `--out` is the caller's path

The CLI resolves `--out` with `path.resolve` in `runShareCreate`, not in `parseShareCreateArgs`, so the
parser's tests keep their literal paths. The Gateway refuses a `sink.path` that is empty or not an
absolute path for its platform (`-32602 ERR_INVALID_PARAMS: sink.path must be an absolute path`).
On Windows, absolute means a drive letter and a separator, or a UNC path. A rooted path with no drive
(`\out.json`) is refused. A file sink with no path stays allowed: the share is stored and no file is
written. An older CLI that sends a relative path is told so, instead of a file landing somewhere the
owner did not choose.

### 8. `incident.proposals { store: false }`

`incident.proposals` accepts `store`, a boolean when present (anything else is `-32602`). With
`store: false`, `remediation.preview(ref)` runs instead of `listAndStore`:

- it reads the record and derives drafts as today, and does not call `syncProposals`;
- `proposals` holds the stored rows, as `listProposals` returns them, except that a `proposed` row
  past its `expiresAtMs` is shown as `expired` (computed for the reply, never written);
- `derived` holds each derived draft whose id is not already stored, in derivation order. Each entry
  carries its deterministic `id`, `kind`, `toolId`, `input`, `confidence` and `evidence`, and no
  storage fields. It is a new type, `DerivedProposalView`, so `ProposalView` and `topProposal`
  are unchanged;
- `recordId`, `version`, `advisory` and `unavailable` are as today.

Nothing in `derived` can be remediated, since `incident.remediate` acts only on a stored proposal.

An `editor` connection always gets `store: false`, whatever it passes: I63 says the editor writes
nothing, and the editor's read is the reason for this change. `cli` and `ui` keep today's behaviour
unless they pass `store: false`. `revive` keeps its validation; with `store: false` it has no effect,
since nothing is stored.

## Tests

Each item gets its tests written first:

- the three tables are total over `ClientKind`; `share.create` and `share.prune` from `mcp` are
  refused;
- a request reaches only its caller's session (not a second `cli`, `editor` or `mcp`), and with no
  origin only `cli` sessions;
- `respondIf`: an editor answering another connection's request, or one with no origin, gets
  `{ matched: false }`, and the request stays pending; `cli` answers any;
- `denyFrom` on disconnect settles that connection's request as denied;
- the request carries the destination;
- the CLI answers its own request, treats a cancel as a denial, serializes prompts, and on a non-TTY
  prints the approve command;
- the Gateway refuses an empty, relative or drive-less `sink.path`;
- `store: false` writes nothing (row counts and `updated_at_ms` before and after), returns id-carrying
  `derived` drafts not already stored, and shows a lapsed `proposed` row as `expired`; an `editor` call
  without `store` writes nothing either.

## Invariants touched

I27 (outbound share consent) is narrowed: the request reaches its caller only, names its destination,
dies with its caller, and only the kinds the ruling names may answer. I63 gains its first approval
exception, the editor's own share, and the `incident.proposals` read stops writing from the editor.
