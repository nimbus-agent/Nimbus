# `nimbus panic`: emergency revoke (Phase 12 Wave 5, row 4)

Status: design, 2026-12-21. Owner choices recorded below; approach A chosen by the owner.

## Intent

The owner reaches for `nimbus panic` when they think someone copied data off their laptop. The
laptop is still with them. Anything Nimbus holds that lets a third party act as the owner, or
reach the owner's gateway, may now be in someone else's hands. Panic makes those copies useless,
all at once and fast, records what it did, and tells the owner exactly what is left for them to do
by hand. It does not try to work out what was taken: it assumes the worst.

A second case, the laptop itself is gone, is served by preparation and by the owner's other
machines (the panic card and the peer-side revoke below), because a command on a missing machine
cannot run.

Roadmap row (`docs/roadmap.md` § Phase 12 Wave 5): "one command, the mesh kill switch: revoke all
federated peer grants, rotate the LAN pairing keys, and disable the HTTP write surface in a single
audited operation." Acceptance: "a subsequent peer query and a subsequent HTTP write both fail, and
the whole sequence appears in the audit log."

## Goals

1. `nimbus panic` severs, in one gateway operation, every door Nimbus itself controls (the fixed
   order and exact keys are in § Step order): stops the LAN listener and ChatOps; deletes every HTTP
   bearer (the write/admin/metrics/policy token, the clipper and agent tokens, the SCIM bearer);
   revokes every delegation and every federated grant; removes every LAN pairing; rotates the
   identity key and the three signing keys (shares, generated tools, org policy).
   Owner ruling 2026-12-21: rotate all three signing keys, accepting that every saved generated tool
   must be re-approved before it runs again. (Correction after review: rotating the share key does
   NOT stop already-sent shares from verifying; a share carries its own public key. See § Signing
   keys for what rotation does and does not do.)
2. Each step writes its own audit row; one summary row ties the run together (a run id in each).
3. A failing step does not stop the others; the result names every step's outcome.
4. Panic prints the **rotation list**: every connector credential it holds, as service, credential
   kind and where to rotate it (a page or command), never the secret itself.
5. `nimbus panic --plan` prints the same inventory and rotation list, changes nothing and writes no
   audit row, for the owner to keep in a password manager or on paper (the
   "panic card"). It contains no secrets.
6. A peer-side command lets the owner's OTHER machine stop trusting the possibly stolen one:
   `nimbus team revoke-peer <peer>` (name is the builder's to settle against the existing `team`
   grammar) revokes every grant that peer holds and removes its LAN pairing, audited. When this
   machine has a policy anchor pinned, it also prints that the owner should run `nimbus policy
   freeze` if the suspect laptop is the anchor (the pin stores the anchor's signing key, not a LAN
   peer id, so the link cannot be derived; § Policy freeze).
7. After panic, the output lists how to restore each thing: re-pair peers, re-mint clipper and agent
   tokens, set a new HTTP write token.

## Non-goals

- Rotating connector credentials at the provider (GitHub, Slack, clouds, and the rest). Panic lists
  them; the owner rotates them. Provider-side revoke endpoints are a possible later step.
- A remote trigger (signal the stolen laptop to panic from elsewhere). It only works when the thief
  keeps Nimbus online, so it is not worth its attack surface.
- Detecting that data was stolen.
- Undo. Recovery is re-pairing and re-minting.
- Disk-encryption warning in `nimbus doctor`: a separate small follow-up (owner agreed).

## Anti-goals (failure even if it "works")

- Panic printing, logging or auditing any secret value, including in the rotation list.
- A panic that reports success while a step silently failed.
- Panic reachable by anyone but the local owner: over LAN, from an `editor` connection (I63), from
  the renderer allowlist, over HTTP, or by the model or an agent.
- A half-run with no record (the reason approach B was rejected).
- A rotation list whose links are invented. A link that is not from the provider's own docs is
  worse than none.

## Constraints

- The gateway is the only Vault writer (non-negotiable 3); panic is a gateway operation. If the
  gateway is not running, the CLI says so and offers to start it (it does not touch the Vault
  itself).
- Owner-only: the IPC methods admit the local owner-write kinds `cli` and `ui` (`isOwnerWriteKind`;
  built: `ui` is admitted by kind, but there is no renderer exposure, the methods are not in
  `ALLOWED_METHODS`, so I7's list does not change). Refused on LAN (add to the LAN refusal set),
  refused to `editor` (I63 tables), not on HTTP, not a model or agent tool.
- Audit rows go through the existing audit chain (`appendAuditEntry` / `recordAudit`) so they are
  BLAKE3-chained like every other row.
- Typed confirmation: the CLI asks the owner to type `panic`; `--yes` skips it for scripts. In a
  non-TTY without `--yes` it refuses (never hangs).
- File-size rule (new files under 500 lines), cross-platform paths, no `any`.

## Approaches considered

- **A. One gateway operation (chosen by the owner).** The CLI makes one IPC call; the gateway runs
  the steps in a fixed order, audits each, continues past a failure, returns per-step outcomes.
  `--plan` reads the same inventory code without mutating, so card and run cannot disagree. Fits
  "single audited operation" literally.
- **B. CLI orchestrates existing revoke IPCs.** Less new gateway code, but not one operation, most
  of those IPCs write no audit row, an interrupted CLI leaves a half-revoked state with no record,
  and the inventory logic would exist twice. Rejected.
- **CLI works without the gateway.** Ruled out: deleting tokens is a Vault write and only the
  gateway writes the Vault.

## Design

### Step order (fixed)

Listeners first (so nothing can re-pair or re-authenticate while the stores are emptied), then the
bearers, then the stores, then the keys:

1. **LAN listener stopped** (`LanServer.stop()`, which force-closes sockets and live Noise
   sessions) and an in-memory latch set that refuses any in-process restart (discovery, config
   reload) for the rest of this gateway's life. The builder lists every component that holds the
   identity keypair in memory (`LanServer` options and the HTTP agents sidecar capture it at boot)
   and makes each one refuse federation work under the latch.
2. **ChatOps stopped** (the live service and its connections) and latched; `chatops.channel.salt`
   rotated. Its bot credentials are Team-Vault entries, listed for rotation, never deleted (§ ChatOps).
3. **HTTP bearers deleted:** `http_api.deployment_token` (write surface, admin console, metrics and
   `PUT /v1/admin/policy` share it; there is no separate policy bearer), the clipper and agent store
   `http_api.web_clipper_tokens` (`revokeClipToken(vault, "*")` exists; an empty store is
   `nothing_to_do`, never a failed delete of an absent key), the SCIM bearer. The builder enumerates
   every HTTP bearer key from code; a test holds the list complete.
4. **Delegations revoked** (all).
5. **Federated grants revoked** for every peer that has one, read from the grants table itself
   (`DISTINCT peer_id` where not revoked, or a store-level `revokeAll()`), never from the current
   pairing list, so an unpaired peer's leftover grant is not missed.
6. **LAN pairings removed** (all).
7. **Identity key rotated:** a new `federation.identity_secret`. Steps 1 and 5–6 have already shut
   everything the old in-memory key could open; the new key is used from the next gateway start,
   and panic says so. If step 1 failed, step 7 reports `failed` with "the old key is still live in
   memory: stop the gateway", because the premise no longer holds.
8. **Signing keys rotated** (§ Signing keys).

Each step: audit row `panic.<step>` with `{runId, outcome, count}` (count only, never values),
including `nothing_to_do`. Summary row `panic.run`. A door closes even when its audit append fails;
that step is then reported failed. If the summary append fails too (the database is unwritable),
panic still returns and prints every step's outcome, the rotation list and the restore steps, and
exits non-zero: the owner is never blind during an incident.

### Signing keys

What rotation does, per key (checked against the code):

- **Generated tools (`toolgen.signing.*`):** saved-tool verification compares the row's key with the
  Vault's current key (`pubkey_rotated`), so after rotation every saved tool refuses to run until the
  owner re-approves it. This is the real protection: a tool planted later and signed with the stolen
  key does not run.
- **Shares (`share.signing.*`):** a share carries its own public key and verifies against it. So
  rotation does not invalidate shares already sent, and it cannot stop a thief from signing new
  shares with the stolen key. What it does: the owner's future shares carry a new key. Panic prints
  the old public key fingerprint so the owner can tell recipients that shares signed with it after
  the panic time are not theirs. (Stated bound.)
- **Org policy (`policy.signing.*`), only if this machine is a policy anchor:** the anchor re-signs
  the policy in force with the new key and updates its own pin in one step that writes the new
  private and public key together and verifies they match before replacing the old pair (a partial
  write must not leave a mismatched pair that boot would reuse). If re-signing fails, the old pair is
  kept and the step reports `failed`. `ensureAnchorKeypair` itself is changed to check that the
  stored public key derives from the stored private key (as the share keypair helper already does),
  so a crash between the two Vault writes can never leave a pair that boot silently reuses. Peers
  that pinned this anchor still trust the old key: § Policy freeze. Not an anchor: `nothing_to_do`.
- `chatops.channel.salt` is rotated with the ChatOps step, so a thief holding the old salt cannot
  link future hashed channel ids to past ones.

### Policy freeze (peer side)

`nimbus policy freeze` (owner-only, audited, y/n confirm) on a peer that pinned the suspect anchor:
sets a persisted `frozen` flag on the anchor pin (schema migration: a column on `policy_anchor_pin`).
While frozen, the gate keeps enforcing the last valid policy, across restarts too (`rehydrate()`
verifies the persisted copy against the still-pinned old key and stays governed), and refuses every
policy update, whatever key signed it. Re-pinning to the new anchor key clears the flag. Deleting the
pin is never the freeze, because an empty pin boots ungoverned.

### ChatOps

ChatOps gets the same treatment as LAN: the running service is stopped (its live connections
closed), an in-memory latch refuses `chatops.start` for the rest of this gateway's life, then its
`chatops.channel.salt` is rotated (ChatOps holds no other Vault key of its own).

The latch must hold inside the transport too. Today `SlackSocketAdapter` reconnects on its own:
`onClose` schedules a timer that calls `start()`, which resets `stopped`; `stop()` does not cancel a
pending timer; `start()` does not re-check `stopped` after `await openSocket()`. So a socket that
dropped just before panic would come back. Fix (a pre-existing bug, fixed here): `stop()` cancels the
pending reconnect timer, the timer callback and `start()` both re-check `stopped` (and the panic
latch) after every await, and a socket opened after `stop()` is closed at once. The other adapters
are checked for the same pattern.

The ChatOps bot credentials live in Team-Vault entries (`teamvault.<entry>.*`, read through
`createTeamVaultView`), not under bare connector keys. Panic does not delete Team-Vault entries
(they are shared with the team; deleting them locally does not revoke them at Slack or Teams), but
the rotation list includes every Team-Vault entry this machine holds, by entry and credential kind.

### Result shape

`{ runId, steps: [{ step, outcome: "done" | "nothing_to_do" | "failed", count, error? }],
rotation: RotationEntry[], restore: string[] }`. The CLI renders it as a short table, then the
rotation list, then the restore steps. Exit code non-zero if any step failed.

### Rotation list

Built from the Vault keys present (`CONNECTOR_VAULT_SECRET_KEYS`, the OAuth keys under `auth/`,
generated tools' per-host credentials under `toolgen.<toolId>.*`, listed by tool and host, and
Team-Vault entries under `teamvault.<entry>.*`, listed by entry): one entry per configured service, `{ service, credential: "personal access token" |
"OAuth grant" | "API key" | ..., rotateAt }`. `rotateAt` comes from a checked-in table keyed by
service. Where no verified provider page is known, the entry says "the provider's token or app
settings" instead of a link (anti-goal: no invented links). The table must cite only the provider's
own documentation; a test holds that every bundled connector service has an entry (link or the
generic text), so a new connector cannot be forgotten.

### `--plan` (the panic card)

Same inventory: which peers have grants, how many LAN pairings, how many clipper/agent tokens, how
many delegations, whether the HTTP write token is set, and the rotation list. Prints to stdout;
`--out <file>` writes it. No secrets, so it is safe to keep outside the machine. The read is not
audited (it changes nothing).

### Peer-side revoke

On a machine paired with the suspect laptop: revoke every namespace grant for that peer and remove
its LAN pairing, one audited operation. This is the only way to stop peers trusting the stolen
identity key: rotating the key on the laptop does not change what peers have pinned. Panic's output
names the peers and tells the owner to run this on each.

## Stated bounds

- A copy of the Vault taken while the owner's OS session was unlocked may still be readable (DPAPI,
  Keychain and libsecret protect the secrets at rest, not from code running as the owner). That is
  why the rotation list exists.
- The local index (SQLite) is not encrypted by Nimbus; panic cannot un-copy it. (Follow-up: the
  disk-encryption doctor check.)
- Peers keep trusting the old identity until the owner runs the peer-side revoke on each.
- Live LAN sessions: the listener stops; an already-open session is closed by stopping the
  listener's sessions (the builder confirms the LAN server can close live sessions; if not, panic
  reports it as a bound and the restart rule covers it).
  Built: `LanServer.stop()` closes live sockets, and every record re-checks the peer's pairing
  (`handleV2Record`), so a peer whose pairing is removed (panic, `team revoke-peer`, `lan remove`)
  is cut at its next record.
- A request already in flight when a peer's pairing is removed still finishes (for example an
  invoke awaiting the owner's approval; the owner can decline it).
- A rotation racing `ensureAnchorKeypair` (or a crash between the two Vault writes) can leave a
  mismatched ed25519 pair. It fails closed until the next ensure regenerates it; the same race
  existed before.
- Panic cannot reach a copy of the Vault on another disk. It only makes what was copied useless
  where the gateway controls it; connector credentials must be rotated at each provider (the
  rotation list).
- The audit rows use `hitlStatus: "not_required"`: the typed confirmation is the CLI's, not an
  executor gate (I4 keeps approval statuses for the gate).

## Settled after the builder check (my calls unless marked)

- **Every HTTP bearer, not just the write token.** Deleting `http_api.deployment_token` also turns
  off the admin console and metrics routes (they share that bearer, `platform/assemble.ts`): that is
  intended. Panic also deletes the SCIM bearer and stops ChatOps (there is no separate policy bearer: `PUT /v1/admin/policy` uses the write token), so an
  identity provider's provisioning and ChatOps stop until the owner sets new ones. The restore list
  names each. The builder enumerates the bearers from code and a test holds the list complete.
- **Identity key outcome:** superseded by § Step order, step 7.
- **LAN:** superseded by § Step order, step 1 (the listener stops first, with a restart latch).
- **Revoke first, then audit.** A door closes even when its audit append fails; the failed append is
  reported as that step's failure (exit code non-zero). A step with `nothing_to_do` still writes its
  row, so the log shows every step was checked. A Vault delete that fails (for instance the macOS I64
  precondition) is `failed`.
- **Two IPC methods.** Both are owner WRITES (`isOwnerWriteKind`: `cli`, `ui`). `panic.plan` changes
  nothing, but it is gated as an owner write, not an owner read, because `OWNER_READ_BY_KIND` admits
  `editor` and the card names every peer and credential; so `editor` is refused it. Both refused on LAN, absent
  from the renderer allowlist, HTTP and every model or agent door. The CLI never starts the gateway
  in a non-TTY; it prints how to start it and exits non-zero.
- **Rotation table.** Verified provider links for the most-used providers (GitHub, GitLab, Slack,
  Google, Microsoft, AWS, Azure, GCP, Atlassian, Notion, Linear, OpenAI, Anthropic and others the
  builder can source from the provider's own docs); every other service gets the generic text. The
  test checks the whole connector roster has an entry. Panic and `--plan` list only services whose
  keys are present in the Vault.
- **Plan vs run.** "Plan equals run" compares the step inventory (counts per step and peer names),
  not the rotation list.
- **Peer-side revoke.** Purely local. Addressed by the peer's pinned key fingerprint, with its name
  shown; a name is accepted only when it matches exactly one peer. Asks y/n (not a typed word),
  `--yes` skips it. Audited.
- **A later step reads an earlier step's own outcome** (from before its audit append): a step whose
  work was done but whose audit row failed is reported `failed`, yet does not make a later step act
  as if that work was not done (e.g. `identity_key` reads `lan_stop`'s own outcome).
- **The I62 key file** is not rotated: it only proves a local connection on this machine, which a
  copy of the files does not give a thief.

## Left to the builder

- The exact peer-side command name and grammar within `nimbus team`.
- Whether stores get "revoke all" helpers or panic iterates existing single revokes.
- The credential-kind labels and the rotation table's contents (with primary-source links only).
- Invariant: whether panic needs a new invariant row (owner-only + audited) or is covered by I62/I63
  plus a test. My call: a new invariant is not needed if the owner-only refusal is held by the
  existing I63 tables and a test proves LAN and `editor` are refused.
- Docs: `cli-reference.md`, `architecture.md`, `roadmap.md` (tick row 4 and its acceptance line),
  `CHANGELOG.md`, file map.

## Acceptance

Each criterion names its test layer.

- E2E (real gateway subprocess): after `nimbus panic --yes`, an HTTP write returns 503
  `write_surface_disabled`; a clipper token is refused; the SCIM route is refused; a LAN connection is
  refused; a federated query from a formerly granted peer is refused; the audit log holds `panic.run`
  and one `panic.<step>` row per step with the same run id.
- E2E: `nimbus panic --plan --json` before the run reports the same per-step counts and peer list as
  the run's result (the rotation list is not compared), and seeded secret values appear nowhere in
  either output.
- Integration: each step against a real temp Vault/SQLite: delegations empty; grants of a peer with
  no pairing revoked; LAN `start()` refused under the latch; identity key differs; a saved generated
  tool refuses to run until re-approved; on an anchor, the policy re-verifies under the new pin and a
  forced mismatch between the two key writes leaves the old pair.
- Unit, with an injected failing step (the step list is a seam): the others still run, the result
  marks it failed, the exit code is non-zero; with the audit append failing too, the result is still
  returned.
- IPC: `panic.run` and `panic.plan` refused on LAN and to `editor`; neither is in the renderer
  allowlist, on HTTP, or a model/agent tool.
- ChatOps (integration): after panic the service is stopped, `chatops.start` is refused and
  `chatops.channel.salt` differs; a Slack reconnect timer scheduled before panic
  fires and does not reopen a socket (injected `scheduleReconnect`), and `start()` racing `stop()`
  leaves no socket open.
- Peer-side revoke (integration): the peer's grants and pairing are gone.
- Policy freeze (integration): after `nimbus policy freeze`, an update signed by the old anchor key is
  refused, the last valid policy stays in force, and still does after a gateway restart; re-pinning
  clears the freeze. `ensureAnchorKeypair` rejects a stored pair whose public key does not derive
  from the private key.
