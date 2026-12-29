# Teams and the local network

Pair with a teammate's gateway, share a namespace, approve together, and reach your own machine over the local network. Part of the [Nimbus CLI reference](../cli-reference.md), which lists every command, the flags they share, the exit codes and the environment variables.

## Team Federation

Peer-to-peer federation between Nimbus Gateways over the encrypted LAN channel (Phase 6 Slice 1). Disabled by default; enable via the `[federation]` section in `nimbus.toml`. With it disabled the gateway does not register these methods, and every `nimbus team` subcommand that needs one exits 1 with `This gateway does not serve <method>: team federation is not enabled. Set enabled = true under [federation] in nimbus.toml, then restart the gateway (nimbus stop, nimbus start).` Every inbound query is answered only through the consent-scoped, leak-proof **query gate** (invariant `I17`): grant + role + consent + declared-namespace filter, returning rank/metadata-free results only. Pairing uses an out-of-band code, which keys a Noise `XXpsk0` handshake and is never sent over the network (since Phase 10 FS2).

### `nimbus team discover`

Discover reachable peer Gateways via mDNS (with a manual fallback). Read-only. This is the default subcommand (`nimbus team` with no argument runs `discover`).

```bash
nimbus team discover
```

### `nimbus team pair <host>[:<port>] <code>`

Pair with a peer Gateway using a one-time, out-of-band pairing code: the 20-character code `nimbus lan open` printed on the host. The code keys the pairing handshake and is never sent, so a network observer or a man in the middle cannot read it or pair in your place; tell it to the other owner over a channel an attacker does not read (aloud, in person). Both gateways must be upgraded to this version: the client never falls back to the old plaintext pairing frame, so a host that stays silent (wrong or expired code, or an old version) gives `no reply`. A code that is not exactly 20 base58 characters is refused before any connection, and the paired peer starts on the v2 (forward-secret) wire.

```bash
nimbus team pair gw.lan:7700 a1b2c3d4e5f6g7h8i9j0
```

### `nimbus team namespace publish <name> --type <T> --service <S>`

Publish a shared scoped namespace. Requires at least one `--type` / `--service` / `--tag` filter; the filters define exactly what a granted peer may query.

```bash
nimbus team namespace publish incidents --type incident --service pagerduty
```

### `nimbus team namespace grant <ns> <peerId> <role> [--standing]`

Grant a paired peer access to a published namespace; `<role>` is `viewer`, `editor` or `owner`. The grant stays until you revoke it. Without `--standing`, Nimbus asks you when the peer first queries the namespace and remembers your answer until the gateway restarts. **With `--standing`, the peer's queries are answered without asking you.**

```bash
nimbus team namespace grant incidents peer:aabbcc viewer
nimbus team namespace grant incidents peer:aabbcc viewer --standing   # never asks you
```

### `nimbus team namespace revoke <ns> <peerId>`

Revoke a peer's access to a namespace. Further answers stop within one sync cycle.

```bash
nimbus team namespace revoke incidents peer:aabbcc
```

### `nimbus team query <ns> <peerId> "<purpose>"`

Send a consent-scoped federated query to a paired peer within a namespace. The answering peer's query gate enforces grant + role + consent (`I17`); a result holds each item's title, kind, date, id (which can be a file path) and at most the first 280 characters of its text, which for a short item is all of it. If the grant has no standing consent, the peer's owner is asked first, so the command may wait for them (see [How long each side waits](#how-long-each-side-waits)).

```bash
nimbus team query incidents peer:aabbcc "open P1 incidents this week"
```

### `nimbus team who-knows <peerId> "<query>"`

Expertise routing — ask a peer "who knows X?" Returns a ranked contributor list with **no** indexed item content transmitted (ranks only).

```bash
nimbus team who-knows peer:aabbcc "src/billing/retry.ts"
```

### `nimbus team schedule <peerId> --from <time> --to <time> --duration <minutes> [--json]`

Ask a paired peer when they are free and print the slots that both calendars leave free (Phase 10, OR-S4-SCHED, invariant `I17` (b)). `<time>` is `2026-11-25T09:00` (your local time), `2026-11-25T09:00Z`, `2026-11-25` (local midnight), `now`, or `+90m` / `+6h` / `+3d`; the window is widened inward to whole 30-minute blocks, must be 30 minutes to 14 days long and must end within 21 days. `--duration` is 15 to 480 minutes. **What crosses the wire:** the peer receives the window and nothing about you; you receive 30-minute free/busy blocks only: no titles, attendees, places, organiser or calendar names. **The peer's owner approves each request** at their terminal (`nimbus team listen`), so the command waits for them (see [How long each side waits](#how-long-each-side-waits)); a denial, no answer in time and an invalid operator identity are all the same refusal (`The peer's owner did not approve the request`), which is different from an empty calendar (that answers all-free). Cancelled or declined events are free; tentative events, unanswered invitations and timed events are busy; all-day events are ignored. Both calendars must have synced within 24 hours (connect one with `nimbus connector auth`). Exit 0 when at least one slot exists, 1 for no slot or a refusal, 2 for a usage error. Needs a running gateway with `[federation]` enabled.

```bash
nimbus team schedule peer:aabbcc --from 2026-11-25T09:00 --to 2026-11-25T17:00 --duration 45
nimbus team schedule peer:aabbcc --from now --to +3d --duration 30 --json
```

### `nimbus team listen`

Shows what colleagues ask you, one question at a time, and takes your answer. Leave it running in a terminal, because each question waits only for a limited time. A system notification says that one is waiting ([`nimbus notifications`](./gateway.md#nimbus-notifications)), but only this command shows it; the desktop app has no screen for these questions yet. A question that was already waiting when you start it is shown too. If team federation is off, it says so; then only questions from the chat bot can come.

```bash
nimbus team listen
```

| What arrives | What a yes does | Answer it without `listen` |
|---|---|---|
| A colleague wants to read a shared namespace (`nimbus team query`, `nimbus team audit`) | Shares every item in it (title, up to 280 characters of text, kind, date and id, which can be a file path) and the list of past team requests. Yes and no are remembered for this colleague and namespace until the gateway restarts. | `nimbus team consent <requestId> approve\|deny` |
| A colleague wants you to erase what one of their users contributed (`nimbus team purge`) | Takes back every namespace grant of this colleague and sends them a signed record. | the same |
| A colleague wants a preflight check (`nimbus preflight`) | Runs the command that your own `nimbus.toml` names, in the folder it names; both are shown. The colleague learns whether it passed, its exit code, or that it ran out of time; its output stays here. | `nimbus preflight approve\|deny <requestId>` |
| A colleague asks when you are free (`nimbus team schedule`) | Tells them which 30-minute blocks are busy. | not possible |
| A colleague wants to run a tool with a team credential, and your rule says that people must approve it (`nimbus team invoke`) | Counts as your vote. All inputs of the tool are shown. | `nimbus team approve\|deny <requestId>` |
| A colleague who delegated to you wants you to decide for them (`nimbus team delegate`) | Lets the action run on their computer. You see its type, not its content. | the same |
| The chat bot has an action that needs you | Lets it run. | the same |

- **No** is preselected. An answer given within half a second after a question appears does not count and the question stays, so a key meant for something else answers nothing.
- Each question says until when it waits, and closes by itself then, or when it is answered in another window, or when whoever asked is gone. Nothing is sent, and your silence is not recorded as a no (see [How long each side waits](#how-long-each-side-waits)).
- While one question is shown, the others wait behind it; the one that ends first comes next. Esc leaves a question open and prints how to answer it later. Ctrl+C at a question does the same; while no question is shown, it ends the program.
- `listen` ends with exit code `1` when the connection to the gateway is lost.

Only the terminal and the desktop app can answer, and only in your own name (invariant `I63`). Another program on this computer is not shown the questions, and its answers are refused. The gateway goes by what a program says it is, which is a claim and not proof.

### `nimbus team consent <requestId> approve|deny`

Answers one request to read a namespace, or to erase a user's contributions, by its id. `nimbus team listen` prints the id when you leave a question open. Exit code `1` when no such request waits (already answered, timed out, or whoever asked is gone).

```bash
nimbus team consent req:1234 approve
```

### Team Vault

Store team-shared secrets in a leak-proof team vault and grant paired peers tool-scoped use of them. Secrets are never returned over the wire (invariant `I19`); a granted peer can only *invoke* a tool that consumes the secret.

### `nimbus team vault put <entry> <service> --secret key=value`

Store one or more secrets for a team-vault entry bound to a connector service. Repeat `--secret key=value` for each field; at least one is required.

```bash
nimbus team vault put prod-stripe stripe --secret api_key=sk_live_xxxx
```

A `github` entry treats `github.pat` and `github.api_base` as one credential: a put that carries `github.pat` replaces the pair, so the entry's base becomes the one in this put, or github.com when the put has none (a stale GitHub Enterprise Server base is deleted), and the PAT is written last. `github.api_base` without `github.pat` is refused, as is a base that fails the same validation as `nimbus connector auth github --api-base`.

```bash
nimbus team vault put eng github --secret github.pat=ghp_xxxx --secret github.api_base=https://ghe.example.com
```

### `nimbus team vault grant <entry> <peerId> <toolId>`

Grant a paired peer permission to invoke one tool against a team-vault entry.

Name the tool by the key its team-credentialed connector session lists it under, `<server>_<tool>`: for the Stripe connector's `stripe_search`, that is `stripe_stripe_search`. The grant check and the session lookup both match the id exactly as written, and the session holds only the `<server>_<tool>` key, so a grant for the bare `stripe_search` can never run. A connector WRITE is refused at the federated door in either form, whatever is granted (invariant `I26`), and so is a connector tool that runs caller-directed code on your machine, read or not: `iac_terraform_plan` evaluates the directory the caller names.

```bash
nimbus team vault grant prod-stripe peer:aabbcc stripe_stripe_search
```

### `nimbus team vault revoke <entry> <peerId> <toolId>`

Revoke a peer's permission to invoke a tool against a team-vault entry. Use the same id the grant named.

```bash
nimbus team vault revoke prod-stripe peer:aabbcc stripe_stripe_search
```

### `nimbus team vault list`

List the team-vault entries and their grants (JSON).

```bash
nimbus team vault list
```

### `nimbus team invoke <peerId> <entry> <toolId> --purpose "<why>" [--args <json>]`

Ask a peer to invoke a granted tool against one of their team-vault entries on your behalf. The peer's gateway runs the tool with team-scoped credentials and returns a leak-proof result (invariant `I19`). `--args` accepts a JSON object of tool arguments. `<toolId>` is the `<server>_<tool>` key the peer granted (see `nimbus team vault grant` above). A connector write is always refused (invariant `I26`), as is a connector tool that runs caller-directed code on the peer's machine (such as `iac_iac_terraform_plan`), and either refusal looks the same as a missing grant. If the peer's gateway has a rule that people must approve this tool, the command waits for them (see [How long each side waits](#how-long-each-side-waits)). They are shown all of `--args`, so more than 8,000 characters of it is refused (`inputs_too_long`) before anybody is asked.

```bash
nimbus team invoke peer:aabbcc prod-stripe stripe_stripe_search --purpose "find order 1234's invoice" --args '{"query":"1234"}'
```

### Delegation & Quorum Approval

### `nimbus team delegate <peerId> --scope kind:value --expires <seconds>`

Delegate your HITL approval authority for a scope to a paired peer for a bounded window. A delegated approval is honored only from a live, in-scope, identity-valid delegate; otherwise it falls back to the local owner (invariant `I20`). A no from the delegate refuses the action. If the delegate does not answer in time, or is offline, you are asked yourself, as you are when the delegation ran out while the delegate was deciding.

```bash
nimbus team delegate peer:aabbcc --scope service:stripe --expires 3600
```

### `nimbus team delegations`

List the active HITL delegations (JSON).

```bash
nimbus team delegations
```

### `nimbus team approve <requestId>` / `nimbus team deny <requestId>`

Answers one vote, or one decision for a colleague or for the chat bot, by its id ([`nimbus team listen`](#nimbus-team-listen) shows them with everything they are about). Exit code `1` when no such request waits (already answered, timed out, or whoever asked is gone). Your answer counts in your own name only, so `--as` with any other name is refused.

```bash
nimbus team approve req:1234
nimbus team deny req:1234
```

**A rule that needs several people.** `[hitl.quorum."<tool>"]` in `nimbus.toml` says how many different people (`approvers`) must say yes within `window_seconds`; one no ends the vote (invariant `I21`). With `approvers = 1` your own answer decides. **Colleagues cannot vote from their own computers yet**, because no Nimbus program sends their vote. So a rule that needs two or more people is met by nobody today: the time runs out and the tool does not run.

### How long each side waits

A request that a person at the other computer must approve has two clocks, and the shorter one ends it.

- **Their gateway** asks for as long as its own settings say: `[federation] consent_timeout_seconds` (30 seconds unless changed, an hour at most), or the `window_seconds` of the rule when several people must approve.
- **Your gateway** waits for the answer:

| You run | Your gateway waits |
|---|---|
| `nimbus team query`, `nimbus team invoke` | 10 minutes |
| `nimbus preflight` | 40 minutes for each peer, all peers at the same time |
| `nimbus team schedule` | your own `consent_timeout_seconds`, plus 15 seconds |
| an action that you delegated | your own `consent_timeout_seconds` but at most 2 minutes, plus 5 seconds; then you are asked yourself |

A peer that is offline is noticed within 5 seconds. "Nobody answered" is never taken for a no: the peer's audit log tells the two apart, and so does the answer, except for a free/busy or an erase request, where you get the same refusal for both.

Your gateway tells the peer how long it waits, so their question closes early enough for the answer to reach you, and it closes at once when your gateway hangs up or stops. A query and `nimbus team audit` are the exception: their question stays open for the peer's whole `consent_timeout_seconds`, because the answer is remembered until the peer's gateway restarts, and your next request for that namespace is answered without asking again. Pressing Ctrl+C in your terminal does not take a request back, and a command or tool that is already running at the peer's side goes on to its end. `nimbus team audit` and the briefs `ghost`, `conflicts` and `huddle` wait 5 seconds for each peer. A peer whose owner still has to agree is missing from that run (the briefs name it among the gaps, `team audit` does not); once they have answered, the next run has their part.

Both gateways need a version after 12.27.0. An older one gives up after 5 seconds when it asks, and its question then closes on your side as well (that of a query or an audit stays open, as above); when it is the one that is asked, its question can outlast your request.

### Audit & GDPR

### `nimbus team audit <namespace> [--purpose "<why>"] [--since <unixMs>]`

Render the merged team-audit timeline for a namespace as a fixed-width table (timestamp, peer, action, HITL status, hash). `--since` filters by unix-millisecond timestamp.

```bash
nimbus team audit incidents --purpose "quarterly review" --since 1715000000000
```

### `nimbus team purge --user <externalId> [--yes]`

GDPR-purge all data for a user across the team. Irreversible; prompts for confirmation unless `--yes` (or `--force`) is passed.

```bash
nimbus team purge --user alice@acme.com --yes
```

### `nimbus team revoke-peer <fingerprint|name> [--yes]`

Stop trusting a peer on THIS machine. Run it on your other machines when a laptop is lost or stolen (rotating the identity key on the laptop does not change what its peers pinned). One audited `team.revokePeer` call revokes every namespace grant, team-vault grant and approval delegation the peer holds and removes its LAN pairing; a session the peer has open is cut at its next message.

```bash
nimbus team revoke-peer 3f9c0a1b2c3d4e5f60718293a4b5c6d7
nimbus team revoke-peer "Asaf's laptop" --yes
```

The peer is named by its key fingerprint (32 hex characters, case-insensitive; the lost machine's panic card prints its own) or by its name, matched exactly and case-sensitively. A name must match exactly one peer: otherwise nothing changes and the fingerprints to choose from are listed. It asks y/n; `--yes` skips that, and without a terminal it is required (else exit 2, nothing sent). Exit `1` on an unknown or ambiguous peer, a gateway that is not running, or any refusal. When this machine has an org-policy anchor pinned, it also reminds you to run [`nimbus policy freeze`](./organization.md#nimbus-policy-freeze---yes) if the revoked machine is that anchor (the pin holds the anchor's signing key, not a LAN peer, so the link cannot be derived). Owner-only (`cli` or `ui` connections), refused over LAN, and refused by a demo-rooted gateway.

---

## LAN Remote Access

Encrypted, relay-free remote access between machines on the same network. Disabled by default. The LAN server starts with `[federation] enabled = true` in `nimbus.toml`; `[lan]` sets its address, port and pairing limits.

Traffic between two gateways is E2E encrypted in a Noise `IK` session (X25519, AES-256-GCM, SHA-256) with an ephemeral key from both sides, so a later theft of either pairing key does not open a recorded session and a recorded request cannot be replayed (invariant I56). Since LAN forward secrecy slice FS3 this is the ONLY wire: the old NaCl-box wire (static key, no forward secrecy, no replay protection) was removed, along with its `[lan] min_protocol` setting.

**A paired machine on a version from before LAN forward secrecy (FS1) must be upgraded to this release or newer to keep LAN federation.** Such a peer is refused: an upgraded gateway closes its old-style connection with no reply, counts it as a failed attempt for that address, and writes one line to the gateway log per hour naming the address and saying to upgrade it; a call this gateway makes to it fails with "no reply ... upgrade that peer". The peer keeps its pairing and starts working again after its upgrade (its first session with this gateway records it as protocol 2); if it cannot be upgraded, `nimbus lan remove <peerId>` drops it. A pairing made with the old plaintext `pair` frame no longer exists as an option: a new peer pairs only with the code-keyed Noise exchange, so both gateways must be upgraded.

**`[lan] min_protocol` is gone.** A config that still says `min_protocol = 1` is ignored (the old wire it asked for no longer exists) and the gateway logs one warning at boot; `= 2` and any other value are no-ops. The gateway does not refuse to start over it: refusing would take every upgraded peer down along with the one the line was written for. Delete the line.

A gateway that cannot open a peer's first message, or does not know the sender, closes without a reply (no oracle); the caller then reports "no reply: the peer may have been re-paired or reset (run `nimbus team pair` again), or it runs a version from before LAN forward secrecy ... (upgrade that peer to the same release or newer)". A connection that does not finish its handshake within 10 seconds is closed.

A set of exfiltration- and management-class methods is forbidden over LAN regardless of peer grants (`FORBIDDEN_OVER_LAN` in `packages/gateway/src/ipc/lan-rpc.ts`, invariant I5) — forbidden namespaces include (but are not limited to) `vault.*`, `updater.*`, `lan.*`, `profile.*`, `audit.*`, `data.*`, `security.*`, `chatops.*`, `tribal.*`, `team.*`, `teamvault.*`, `hitl.*`, `identity.*`, and `scim.*`, plus the full-method forbids `connector.addMcp`, the `extension.*` management methods, `index.reembed` / `index.reembedCancel`, the federation management/asker methods (`federation.discover` / `pair` / `peers` / `namespace.*` / `ask*`), your own answers to what colleagues ask (`federation.consentRespond` / `preflightRespond` / `approvalRespond`), and the share owner-action chokepoints `share.create` / `share.prune` / `share.approvalRespond` (the I27 outbound-publish gate). The answering methods `federation.query` / `federation.expertise` / `federation.invoke` (gated by I17 / I19) stay admitted. The read-only share methods (`share.verify` / `list` / `get` / `pubkey`) are not on the list either, but a paired machine cannot call them: the LAN server answers `federation.*` methods only.

### `nimbus lan status`

Show LAN server state: whether LAN is enabled, whether a pairing window is open, the listen address, and every peer with its recorded protocol (`v2` has completed a forward-secret session with this gateway; `v1` has never, so it is a peer from before FS1 and cannot connect), with a warning while any peer is on `v1`. A peer moves to `v2` after its first session with this gateway once it is upgraded, or when you pair it again. This is the default subcommand (`nimbus lan` with no argument runs `status`).

```bash
nimbus lan status
```

---

### `nimbus lan open`

Open a 5-minute pairing window and print a one-time pairing code (with its expiry). A peer pairs against this window using the code.

```bash
nimbus lan open
```

---

### `nimbus lan close`

Close the active pairing window early.

```bash
nimbus lan close
```

---

### `nimbus lan peers`

List all paired peers with their ID, write-allowed flag, and display name.

```bash
nimbus lan peers
```

---

### `nimbus lan grant <peerId>`

Record a write flag for the peer. It unlocks nothing today: a paired peer can call only the federation answering methods.

```bash
nimbus lan grant abc123
```

---

### `nimbus lan revoke <peerId>`

Clear the peer's write flag. They remain paired.

```bash
nimbus lan revoke abc123
```

---

### `nimbus lan remove <peerId>`

Unpair a peer. Their stored public key is deleted; any active session is terminated.

```bash
nimbus lan remove abc123
```
