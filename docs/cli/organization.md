# Identity, policy and chat

Sign-in with an identity provider, a signed policy for everyone, the chat bot and the capture of answered questions. Part of the [Nimbus CLI reference](../cli-reference.md), which lists every command, the flags they share, the exit codes and the environment variables.

## Identity & Access

Enterprise SSO/OIDC and SCIM provisioning for the Phase 6 federation layer (Slice 3). Identity gates **federation only** — local `ask` / `search` are never affected. Disabled by default; enable via the `[identity]` / `[scim]` sections in `nimbus.toml`. Raw ID/refresh tokens and the SCIM bearer live only in the Vault (invariant I18); ID tokens are validated (RS256) on every session.

### `nimbus identity login`

Start the OIDC device-code login flow. The Gateway prints a verification URL and a user code; open the URL in a browser and enter the code to complete sign-in. It is never a default: a bare `nimbus identity` prints usage and exits `0`. On an install without an `[identity]` section, `nimbus identity status` (and the other subcommands) print `identity is not configured (add [identity] to nimbus.toml)` instead of a raw `Method not found`; `nimbus scim`, `chatops` and `tribal` do the same for `[scim]`, `[chatops]` and `[tribal]`.

```bash
nimbus identity login
```

---

### `nimbus identity status`

Show the current operator session (issuer, subject/email, validity window) as JSON.

```bash
nimbus identity status
```

---

### `nimbus identity logout`

Clear the current operator session and remove the Vault-stored tokens.

```bash
nimbus identity logout
```

---

### `nimbus identity list-bindings <email>`

List the federation peer bindings for a provisioned user.

```bash
nimbus identity list-bindings alice@acme.com
```

---

### `nimbus identity bind <email> <peerId>` / `unbind <peerId>`

Administratively bind a provisioned user to a federation peer (or remove the binding). Credential-mutating; CLI-only (not exposed to the desktop UI).

```bash
nimbus identity bind alice@acme.com peer:aabbcc
nimbus identity unbind peer:aabbcc
```

---

### `nimbus scim status`

Show the SCIM provisioning endpoint status (enabled, user count) as JSON. This is the default subcommand (`nimbus scim` with no argument runs `status`).

```bash
nimbus scim status
```

---

### `nimbus scim set-token <token>`

Store the SCIM bearer token (the trust anchor the IdP presents on SCIM 2.0 requests) in the Vault. Credential-mutating; CLI-only.

```bash
nimbus scim set-token "$SCIM_BEARER"
```

---

### `nimbus scim list-users`

List the SCIM-provisioned users as JSON.

```bash
nimbus scim list-users
```

---

### `nimbus scim deprovision <email>`

Deprovision a user. Marks the SCIM user inactive and auto-revokes their federation grants/bindings. Credential-mutating; CLI-only.

```bash
nimbus scim deprovision alice@acme.com
```

---

## Org Policy

Signature-verified organization policy for the Phase 6 federation layer (Slice 4). Enforcement reads a resolved, monotonic-stricter `EnforcedPolicy` — never the raw policy TOML — and resolution is tighten-only and fail-closed to the last-valid/baseline policy (invariant `I22`). Channel↔namespace bindings and resource→owner ownership for ChatOps live in `[policy.chatops.*]`.

### `nimbus policy show`

Display the current org policy as JSON. This is the default subcommand (`nimbus policy` with no argument runs `show`).

```bash
nimbus policy show
```

`show`, `verify`, `sign`, `push` and `refetch` accept `--json`. Pass it in scripts: the next major version prints text without it.

---

### `nimbus policy verify`

Verify the org policy signature and print the validation result as JSON.

```bash
nimbus policy verify
```

---

### `nimbus policy sign <file.toml>` / `nimbus policy push <file.toml>`

Sign a policy TOML file and apply it. `push` is an alias for `sign`.

```bash
nimbus policy sign ./org-policy.toml
nimbus policy push ./org-policy.toml
```

---

### `nimbus policy trust <pubkeyBase64>`

Pin an org-policy anchor public key (base64). Subsequent policies must verify against a trusted anchor.

```bash
nimbus policy trust BASE64_PUBKEY
```

---

### `nimbus policy refetch`

Fetch the latest policy from the configured policy source and print the result as JSON.

```bash
nimbus policy refetch
```

---

### `nimbus policy freeze [--yes]`

On a peer that pinned an anchor you suspect is compromised (a stolen anchor laptop), freeze the pin: the gateway keeps enforcing the last valid policy, across restarts too, and refuses every policy update whatever key signed it. Audited (`policy.freeze`). Pinning the anchor's NEW key with `nimbus policy trust <newPubkey>` clears the freeze; pinning the same frozen key again is refused.

```bash
nimbus policy freeze
nimbus policy freeze --yes
```

It asks y/n (a "no" changes nothing and exits 1); `--yes` skips that, and without a terminal it is required (else exit 2, nothing sent). Exit 1 when no anchor is pinned. Owner-only and refused over LAN.

---

## ChatOps

A bidirectional Slack/Teams `@nimbus` bot (Phase 6 Slice 5). Read queries are answered from the shared index; structured write commands (`@nimbus run <action> service=<svc> …`) route to the resolved resource owner's HITL approval before executing — the bot never bypasses the consent gate (invariant `I23` bounds the operational reply surface). Disabled by default; enable via the `[chatops]` section in `nimbus.toml`. Channel↔namespace bindings and resource→owner ownership live in the signed org policy (`[policy.chatops.*]`). The subcommands are local/CLI-only (forbidden over the LAN wire); only `chatops.status` is exposed to the desktop UI.

**Wave 4 writes in chat (Phase 9.7 D0c).** A write that needs a typed confirmation (for example `github.pr.merge`) posts a confirm card to the originating channel instead of a plain Approve/Reject card. In Slack the card has **Confirm** and **Reject** buttons; **Confirm** opens a modal asking for the confirm text exactly (shown on the card, for example `github/merge acme/api#42`). In Teams the card has a text field with **Approve** and **Reject**. Only the resource owner's answer counts, and only an exact match approves; typing `approve` in the channel does not. The Slack app needs **Interactivity** enabled (App Manifest `settings.interactivity.is_enabled: true`; Socket Mode needs no request URL) and the `views:write` bot scope. There is no new command or flag.

### `nimbus chatops status`

Show whether ChatOps is enabled and, per platform, whether the transport is connected and how many policy-bound channels it serves. Default subcommand (`nimbus chatops` with no argument).

```bash
nimbus chatops status
```

### `nimbus chatops start` / `nimbus chatops stop`

Start or stop the bot transports (Slack Socket Mode connection / Teams webhook dispatch).

```bash
nimbus chatops start
nimbus chatops stop
```

`stop` also cancels a pending Slack reconnect, so a socket that dropped just before cannot come back. A transport that fails to start leaves ChatOps stopped, so `nimbus chatops start` can be retried. After [`nimbus panic`](./security.md#nimbus-panic) ChatOps is latched off for the rest of that gateway process: `start` is refused (`panic_latched`) until the gateway restarts.

### `nimbus chatops test "<message>"`

Dry-run the command parser against a message without sending anything — prints the parsed `read` / `write` / `refused` result. Useful for checking how a phrasing is interpreted.

```bash
nimbus chatops test "run deployment.rollback service=payment-service version=v1.4"
```

---

## Tribal-Knowledge Extraction

Detects repeated questions in an allowlisted set of Slack/Teams channels and, on your HITL approval, captures a synthesized Q&A into a config-pinned shared knowledge base (Notion/Confluence) — Phase 6 Slice 6c, behind invariant `I25` (the KB write destination comes from local config only, never the caller). Disabled by default; enable via the `[tribal]` section in `nimbus.toml`. The subcommands are local/CLI-only (forbidden over the LAN wire); only `tribal.status` / `tribal.list` are exposed to the desktop UI.

**Configuration (`nimbus.toml`):**

```toml
[tribal]
enabled = true
match = "embedding"            # or "embedding+llm" for a precision second pass
min_occurrences = 3            # fire a suggestion after N occurrences of a question
window_days = 14               # within this rolling window
cooldown_days = 30             # after capture/dismiss, suppress re-suggestion this long
watch_channels = ["C123ABC"]   # REQUIRED non-empty when enabled (fail-closed privacy boundary)

# At least one capture destination — the owner's local config is the ONLY source of the
# destination (I25); a `--target` selector on capture just picks which one.
[tribal.notion]
database_id = "<notion-database-id>"

[tribal.confluence]
space_key = "ENG"
parent_page_id = "<parent-page-id>"
```

> **Deployment note (Slack):** seeing non-mention channel messages requires the deployed Slack app manifest to subscribe to the `message.channels` bot event. Without it the watcher only sees `@nimbus` mentions (degraded, not broken). **Cost note:** every watched-channel question is embedded locally (MiniLM, no network) before the cheap question-classifier and the channel allowlist short-circuit non-questions — keep `watch_channels` scoped to the channels where Q&A actually happens.

### `nimbus tribal status`

Show whether the watcher is enabled and how many clusters are tracked. Default subcommand.

```bash
nimbus tribal status
```

### `nimbus tribal start` / `nimbus tribal stop`

Pause/resume ingestion of inbound messages without restarting the gateway.

### `nimbus tribal list [status]`

List tracked clusters, optionally filtered by `pending` / `suggested` / `captured` / `dismissed`.

```bash
nimbus tribal list suggested
```

### `nimbus tribal capture <cluster-id> [--target notion|confluence]`

Synthesize a draft answer + citations for a cluster and write it to the KB **after your HITL approval**. `--target` is required only when both `[tribal.notion]` and `[tribal.confluence]` are configured; the destination database/space/parent is always taken from local config, never from the command. Also available in-chat as `@nimbus tribal capture <cluster-id>`.

```bash
nimbus tribal capture tq_ab12cd34ef56 --target notion
```

### `nimbus tribal dismiss <cluster-id>` · `nimbus tribal scan`

`dismiss` suppresses a cluster (enters cooldown); `scan` re-fires suggestions for any pending cluster that already crossed the threshold.
