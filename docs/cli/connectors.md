# Connectors

Watch the syncs of the services you connected, change how often they run, and remove or move them. Part of the [Nimbus CLI reference](../cli-reference.md), which lists every command, the flags they share, the exit codes and the environment variables.

## `nimbus connector list`

List all connectors and their current health state.

```bash
nimbus connector list
nimbus connector list --json
nimbus connector list --json | jq -r '.[] | select(.healthState != "healthy") | .serviceId'
```

**Health states:** `healthy` · `degraded` · `error` · `rate_limited` · `unauthenticated` · `paused` · `not_configured`

**A connector nobody set up** (`not_configured`: no credential in the Vault) is never synced. At each interval the scheduler only looks whether a credential has appeared. The table shows `—` for its STATUS, LAST SYNC and NEXT SYNC (a connector that synced earlier and then lost its credential shows no last sync either). It gets no sync telemetry (`nimbus telemetry show`, `nimbus connector status --stats`), no `sync.completed` event and no anomaly score. In `--json` its row still carries the scheduler's own `status` (`ok`: nothing failed) and `nextSyncAt` (the next look).

**`--json` shape.** A JSON array of the raw `connector.listStatus` rows — `serviceId`, `status`, `lastSyncAt`, `nextSyncAt`, `intervalMs`, `itemCount`, `lastError`, `consecutiveFailures`, `healthState`, `healthRetryAfterMs` (timestamps are epoch ms or `null`, not the relative "5m ago" strings the table renders). With no connectors registered the output is `[]`, not the human "No connectors registered yet" hint.

**A sync that runs or waits for its turn** is named under the table ("Syncing now:") with its time, the items saved so far and its last activity, or how many other syncs are ahead of it. In `--json`, and in `connector status`, that is the row's `progress`: `phase` (`queued`, `working` or `waiting`), `startedAt`, `itemsSaved`, `lastActivityAt`, `waitingUntil` and `queuedBehind`. The field is absent when no sync of the service runs or waits.

---

## `nimbus connector status <name>`

Show detailed status for a single connector.

```bash
nimbus connector status github
nimbus connector status github --stats   # Attach the 15 most recent sync-telemetry rows
```

Output is always JSON; `--stats` is the only flag read. For `github` and `github_actions`, a row gains `instance` (the Enterprise Server `host[:port]`, never a URL or a credential) while a valid `github.api_base` is stored; it is absent for github.com. Each telemetry row carries `startedAt`, `durationMs`, `itemsUpserted`, `itemsDeleted`, `bytesTransferred`, `hadMore`, `errorMsg` and `itemsDropped` — items an extension's sync returned but the gateway refused to write (an undeclared type, a malformed or an oversized item), which is 0 for every built-in connector.

---

## `nimbus connector sync <name>`

Trigger an immediate sync for a connector. It also refreshes what the connector otherwise reads on a slower interval of its own: your open work, reviews, on-call shifts and alerts. After a service refused one of those reads, for example Jira for on-call shifts or alerts, that one waits until its retry time, also in a manual sync.

```bash
nimbus connector sync github
nimbus connector sync google_drive
nimbus connector sync google_drive --no-wait   # Return once the gateway has accepted it
```

**In a terminal** one line shows how far the sync is until all of it is done, and then the result:

```text
google_drive   queued behind 2 other syncs
google_drive   working   2m 10s   1,240 items   last activity 1s ago
google_drive   waiting   3m 5s   1,240 items   request limit of the service, goes on in 40s
google_drive   working   6m 2s   1,240 items   no sign of life for 2m 0s: it may be stuck
```

"It may be stuck" appears after two minutes without a request or a saved item. Nimbus stops nothing because of it: a connector that makes one long call (a cloud's command-line tool, a large download, IMAP) can look like this and still be working. Items are the ones saved, changed ones included; cost data and code ownership show activity but no count. No percentage is shown, because most services do not say how much there is. Ctrl+C stops the watching, not the sync.

**Without a terminal** (a script, a pipe) there is no live line: the command returns when the first part of the sync is done, and prints `Synced: <name>`. The rest of a long sync goes on in the background.

A sync can end well without reading everything, for example when a source is larger than the most a connector reads in one run. `sync` then adds `It did not read everything: <reason>`, `nimbus connector list` names the connector under its table, `status` has it as `stoppedEarly`, and the desktop app shows it on the connector's tile. The next sync that reads to the end removes it.

**Exit codes:** `0` = synced, or accepted with `--no-wait`; `1` = the sync failed or was refused, with the reason; `130` = Ctrl+C.

---

## `nimbus connector pause <name>` / `resume <name>`

Pause or resume sync scheduling for a connector without removing its credentials.

```bash
nimbus connector pause github
nimbus connector resume github
```

---

## `nimbus connector set-interval <name> <duration>`

Override the sync interval for a connector. A sync that is overdue when the gateway starts runs after its interval or five minutes, whichever is shorter. The shortest interval is one minute; a shorter one is refused. A change made during a sync, like a pause or a resume, stays when the sync ends. The duration is unit-suffixed (`ms`, `s`, `m`, `h`) — a bare number is rejected with `Invalid duration "300" (use e.g. 5m, 1h, 30s)`.

```bash
nimbus connector set-interval github 5m
nimbus connector set-interval google_drive 1h
```

---

## `nimbus connector history <name>`

Show the health transition history for a connector — useful for diagnosing flapping or persistent errors.

```bash
nimbus connector history github
nimbus connector history github --limit 50
```

Output is always JSON. Transitions older than 30 days are deleted once a day; the newest 500 of each connector, the most this command shows, are kept at any age.

---

## `nimbus connector reindex <name>`

Set how much text a connector stores, and take away stored text that is above it. It fetches nothing. The Gateway preserves Vault credentials; only index rows are rewritten.

```bash
nimbus connector reindex github
nimbus connector reindex slack --depth metadata_only
nimbus connector reindex notion --depth summary
nimbus connector reindex confluence --depth full
```

**Depth values:**

| Depth | Effect |
|---|---|
| `metadata_only` *(default for this command)* | IDs, timestamps, titles, URLs, owners — no body content. Suppresses both `body` and `body_preview`; a connector's fetched text is discarded before it reaches the index. |
| `summary` | Metadata + a 512-character prefix of each item's body, stored in `body_preview`. There is no summarizer — it is a plain truncation, and it never claims completeness (`body_complete` stays 0). |
| `full` | Metadata + full body content up to the connector's cap (16 KiB for prose-heavy item types, 512 characters otherwise) — the largest index footprint. |

`metadata_only` is the default **only for `nimbus connector reindex` when `--depth` is omitted** (the CLI passes `metadata_only` explicitly in that case, and the reindex persists it). It is not the depth a connector starts at: a connector that has never had its depth explicitly set — a fresh install's first sync — resolves to `full`, since `sync_state` rows are always written with `depth = 'full'` (`connectors/health/rows.ts` `upsertHealthRow`) and a missing `sync_state.depth` row also resolves to `full`. Running `reindex` without `--depth` therefore *lowers* a connector's depth from its `full` starting point — pass `--depth full` explicitly to reindex without changing it.

Output reports the resolved mode, the number of items affected and what later syncs do. A name that is no configured connector loses its stored text, and no depth is saved for it. A sync that is running keeps the depth it started with, so run the command again when it is done. Up to 12.24.0 the depth was not saved and `summary` did nothing. The depth is persisted as the connector's default and is enforced on **every** subsequent sync, not only at `reindex` time — every connector's item-writing code path is routed through a shared depth chokepoint (`upsertIndexedItemForSync`) that coerces the row to the configured depth before it is written, so a `metadata_only` or `summary` connector never accumulates full bodies between explicit reindexes.

**Deepening is not retroactive.** Lowering the depth rewrites existing rows immediately (bodies are stripped or clamped in place), but **raising** it does not bring back text that was never stored: `--depth full` on a connector that has been running at `summary` or `metadata_only` reports `0` items affected and switches the setting for future syncs only. The Gateway has no copy of the discarded bodies to restore from — they have to be fetched again. To recover them, either force a fresh sync (`nimbus connector sync <name> --full`, which re-fetches from scratch rather than resuming the stored cursor) or run `nimbus index rebody --service <name>` for the connectors that support it. This asymmetry has always been in the code; it becomes visible for the first time now that depth is actually enforced between reindexes.

---

## `nimbus connector remove <name>`

Remove a connector: deletes all associated Vault entries and index rows atomically. For a user MCP server it also deletes that server's sandbox working directory, best-effort.

```bash
nimbus connector remove github          # Prompts: y/n
nimbus connector remove github --yes    # Skip confirmation (-y also works)
```

> **Irreversible.** On success the command prints the number of index rows deleted plus the Vault keys it cleared, and nothing restores them. Take a snapshot first (`nimbus db snapshot`) if you may want the index rows back.

The CLI asks for confirmation before it sends `connector.remove`. Declining the prompt (or cancelling it with Ctrl-C) prints `Cancelled.` and sends nothing. Outside an interactive shell — piped, or run from a script — there is no prompt to answer, so the command refuses with a non-zero exit rather than waiting for input; pass `--yes` or `-y` to proceed non-interactively.

`connector.remove` is also a HITL action on the Gateway side, but you are only asked once: the CLI confirmation *is* the consent decision, and the CLI answers the Gateway's consent request with it. A declined prompt never reaches the Gateway at all, and `--yes` covers both — the auto-approval is still noted on stderr (`[--yes] auto-approving HITL request: …`) so it shows up in a script's log.

**A Wave 4 (infra or production) connector write is the exception to every non-interactive answer.** Its consent request carries a confirm text (`<service>/<verb> <target>`, for example `github/merge acme/api#42`); the CLI prints the prompt, then asks `Type exactly <text> to approve`, and approves only on that text typed exactly (compared exactly as typed: no trimming, case matters; an empty answer or Ctrl-C declines). `--yes` and `--script-consent-source` (and `NIMBUS_SCRIPT_CONSENT_SOURCE`) cannot type it: both DENY the request and print `[consent] this action needs a typed confirmation, which --yes and scripted consent cannot give; denied. Run it interactively.` on stderr; a scripted decision line is not consumed by it and the script file takes no `typed` field.If the Gateway rejects the removal anyway (for example an org policy that forbids it), the command exits non-zero with the rejection reason and removes nothing.

**Google and Microsoft connectors can share a sign-in.** Removing one signs out only that connector, and it stays signed out after a Gateway restart; `nimbus connector auth <name>` brings it back. The provider's other connectors stay signed in. A Google connector that used the shared key (`google.oauth`) gets its own copy, and the shared key is deleted. Each Microsoft connector signs in for itself: `nimbus connector auth <name>` saves its token under its own key and leaves the others' alone. A shared key (`microsoft.oauth`) from an earlier version still serves the connectors its token covers, and no sign-in writes it. A removal keeps it while a kept connector can use it; otherwise it puts a kept connector's own token in its place, or deletes the key when there is none. Removing the last one deletes every key of that provider.

**An extension-backed id is refused.** When the id is one an approved extension syncs under — its `ext_` id, or the legacy connector id it is bound to (for example `readwise` once a Readwise extension is bound to it) — the Gateway refuses with `ERR_CONNECTOR_IS_EXTENSION` (JSON-RPC `-32602`), naming `nimbus extension remove <extension-id>`, and removes nothing. That command is the one removal path for such a connector: it also stops the extension and withdraws its approval, which `connector remove` would leave running. `nimbus connector pause`, `resume` and `sync` still work for the id.

---

## `nimbus connector migrate list | accept <id> | decline <id> | retry`

When a release moves a built-in connector out of the bundled set and into a signed extension from the
official Nimbus registry, an existing user of that connector is asked once whether to keep it
(Readwise is the first, and it is live: Readwise is no longer bundled in the gateway and ships as the
signed extension `com.nimbus.readwise`). The gateway checks at every start: if you had the connector
configured (its credential is set in the Vault), it fetches and fully verifies the extension from the
built-in official registry, stages it WITHOUT installing it, and pauses the connector's sync with a
reason `nimbus doctor` names. If you never configured it, nothing happens: no download, no prompt.
A token set later, for example from the desktop connector catalog, with no extension installed is
picked up only at the next gateway start or `migrate retry`, which is when the migration is prepared.

```bash
nimbus connector migrate list                 # every migration, its state and the next step
nimbus connector migrate list --json
nimbus connector migrate accept <id>          # keep it: one approval, at a terminal
nimbus connector migrate decline <id>         # keep it off; your items stay in the index
nimbus connector migrate retry                # prepare failed and declined migrations again
```

**`accept <id>`** asks ONE question, under the `extension.migrate` action type: the publisher, the
version, the key fingerprint, and the same access as before — the network line is worded from this
machine's live sandbox, so where the sandbox cannot limit the extension to its hosts (Windows, or
Linux without the helper) it says so instead of naming the hosts alone.
That one approval installs the extension, approves it to run, and points it at your EXISTING
credential (no re-entry). The extension then writes into the connector's existing namespace, so the
items you already have are updated in place, never duplicated, and the connector's sync position
carries over. Like `nimbus extension approve`, it requires a terminal on both stdin and stdout and has
no `--yes`; `NIMBUS_SCRIPT_CONSENT_SOURCE` never answers it. The extension's live read tools are not
offered to the model unless you later run `nimbus extension approve <extension-id> --model`. If the
sandbox cannot confine the extension on this machine, the prompt says so: you can still accept, and
sync stays paused with the reason and the fix until the sandbox works.

**Answering no** leaves the migration `awaiting_approval` and changes nothing; the command says so and
names `decline`. Declining is its own verb: **`decline <id>`** deletes the staged package, keeps your
existing items, and keeps the connector off; the next start does not ask again.

**`retry`** prepares again every migration that failed (offline, a registry error, a package that no
longer matches what the release expects) AND every one you declined — it is how you change your
mind about a decline. An approved migration is never touched.

**Already installed.** If the extension is already installed (you ran `nimbus extension install`
yourself, or an earlier attempt got that far), the gateway checks it before fetching anything and
before any prompt. What happens depends on what it finds:

- **Official copy, approved to run with your existing credential** (the approval matches the installed
  version and files): the migration finishes as approved and the connector's sync resumes, with no
  question asked.
- **Official copy, approval missing or out of date** (given before this release, or before an update):
  the migration fails, and the row and `nimbus doctor` show only the one step,
  ``run `nimbus extension approve <extension-id>` to resume sync``. Re-approving points the extension
  at your existing credential and resumes the sync itself; `migrate retry` is not needed. The failed
  row stays in `migrate list` until the next start or `retry` re-evaluates it. Add `--model` to that
  approval if you want the model to see the extension's tools: every approval states the whole grant.
- **Official copy, but disabled:** the migration finishes as approved and the connector stays paused
  with ``run `nimbus extension enable <extension-id>` to resume sync``; enabling it resumes the sync.
- **Not the official copy** (another registry, another publisher, or a copy that no longer verifies, so
  it is not bound to the connector): the migration fails, saying it is not the official one, and
  nothing is changed. Inspect it with `nimbus extension list`; do not remove it on the migration's
  account.

In none of these cases is anything removed. Do not run `nimbus extension remove` to "fix" a migration
for a bound extension: it deletes every item the connector indexed and its credential.

**A pause of your own can be undone.** If you ran `nimbus connector pause readwise` while a migration
row was still failed or awaiting, a later start or `migrate retry` that finds the extension installed,
bound and approved resumes the sync, as it does for any other settled migration. Pause it again
afterwards if you want it off. A migration that is already approved or declined is never touched.

**After an extension update, approve again.** Once migrated, Readwise updates through the official
registry like any extension, and an applied update changes the extension's files, so the run approval
no longer matches. Sync pauses with ``updated to <version> — run `nimbus extension approve
com.nimbus.readwise` to resume sync`` (`nimbus doctor` names it) until you approve again; the
extension does not run before then. This is by design: an approval covers exact bytes.

**Runtime off.** With `[extensions] runtime = false` nothing is fetched and no migration is recorded;
the connector is paused with the reason "`<Name>` moved to an extension, and the extension runtime is
off (`[extensions] runtime = false`) — turn it on, then run `nimbus connector migrate retry`", and
`accept` is refused with `ERR_EXTENSION_MIGRATION_RUNTIME_DISABLED`. The runtime switch is read when
the gateway starts, so turn it on, restart, then run `retry`. `accept` also refuses, before the
prompt, when the Vault has learned a different key for the extension's publisher since the package was
staged (`the Vault already holds a different key for publisher "…"; refusing to replace it`).

**Known loss.** A few items the built-in connector indexed may not carry over: items dated before
1970, and items whose metadata is larger than 64 KiB, are dropped by the extension sync path. The
prompt says this too.

**Read tools.** After the move, Readwise's live read tools are the extension's: calling one with
`nimbus connector call ext_com_nimbus_readwise ...` asks for your approval each time, and they are not
offered to the model unless you approve with `--model`. Questions are still answered from the index.
`nimbus connector remove readwise` is refused for the bound extension (`ERR_CONNECTOR_IS_EXTENSION`);
`nimbus extension remove com.nimbus.readwise` is the removal path.

All four `migration.*` methods are refused over the LAN channel. The desktop app can list pending
migrations and accept one by its id (`migration.list` and `migration.accept`, security invariant I46);
`decline` and `retry` are CLI-only. `accept`, `decline` and `retry` are refused on a demo gateway
(`--demo`), which never prepares a migration.
