# Extensions

Install, approve, inspect, update and remove extensions, choose the registries they come from, and see what the trust feed says. Part of the [Nimbus CLI reference](../cli-reference.md), which lists every command, the flags they share, the exit codes and the environment variables.

Installing an extension does not run it. `nimbus extension install` copies a package, hashes it, verifies a publisher's Ed25519 signature and records it; `nimbus extension approve` then lets it run, sandboxed, on first use, and you call its tools yourself with `nimbus connector call ext_<id>`. The agent sees an extension's tools only after `nimbus extension approve <id> --model`, and every call it makes still asks you first. Extensions come from **registries**: signed static folders or websites you add with `nimbus registry add`, each pinned to its own root key, with no Nimbus-run service in between. Authors publish with `nimbus extension publish`, which opens a pull request against the registry's repository. Readwise is the first first-party connector shipped this way rather than bundled. The other ~90 first-party connectors are still bundled, and they are what the agent mostly uses. A local Extension Marketplace is in the Tauri desktop app, published (experimental) with each `vX.Y.Z` release since Phase 9 slice 4b-1.

## `nimbus extension install <path | id> [--registry <name>] [--version <v>] [--channel beta] [--accept-publisher-key <fingerprint>] [--publisher-key <path>] [--yes]`

Install a third-party extension, from a local path or from a registry you added with `nimbus registry add`. The manifest SHA-256 is verified before installation.

> **Install does not run anything; an approval does.** Install copies the package, hashes it, verifies a publisher's Ed25519 signature (I16), records it and enables it. An extension runs only after a separate `nimbus extension approve` (below), and then only as a sandboxed MCP server that you invoke yourself with `nimbus connector tools|call ext_<id>`. It adds tools to `nimbus ask` only if you approve it with `--model`. To run your own MCP server without the extension machinery, use `nimbus connector add --mcp`.

```bash
nimbus extension install ./nimbus-my-connector
nimbus extension install ./nimbus-ext.tar.gz
nimbus extension install com.example.notion
nimbus extension install com.example.notion --registry main --channel beta
```

**Connector requirements.** When the package (or a dependency the install adds) declares `requires.connectors`, the install approval ends with a `Needs:` block, and the output prints it again before the JSON summary, one line per connector:

```text
Needs:
  github: not connected — run: nimbus connector auth github --token <token>
  slack: connected, never synced — run: nimbus connector sync slack
```

The other lines are `connected`, `not a connector this Nimbus knows`, and `status unavailable` when Nimbus could not read the connector's credential, or when the extension a moved connector belongs to is installed but its manifest no longer reads or it came from another source (no fix is offered then). A connector that signs in with a token reads `nimbus connector auth <id> --token <token>`; thirteen of them need more than `--token` (or something other than a token), and the printed command names every required flag with the placeholders `connector auth` itself prints: `jira` and `confluence` (`nimbus connector auth jira --username <email> --token <api_token> --api-base <url>`), `bitbucket` (`--username <atlassian_email> --token <api_token>`), `sentry` (`--token <token> --sentry-org <slug>`), `jenkins` (`--username <user> --token <api_token> --api-base <url>`), `grafana` (`--api-base <url> --token <api_token>`), `discord` (`--token <bot_token> --enable`), `datadog` (`--datadog-api-key <api_key> --datadog-app-key <app_key>`), `kubernetes` (`--kubeconfig <path>`), `aws` (`--aws-profile <profile>`, the shortest form; a key pair with `--aws-access-key`, `--aws-secret-key` and `--aws-region` also works), `azure` (`--azure-tenant-id <id> --azure-client-id <id> --azure-client-secret <secret>`), `gcp` (`--gcp-credentials-json <path>`) and `iac` (`--enable`). One that `connector auth` cannot set up reads one `nimbus vault set <key>` per setting. An extension-owned connector reads `not connected — run: nimbus extension approve <id> && nimbus extension credential set <id> <name>`, naming only the credentials that are not stored yet (just the approval when they all are); `nimbus extension enable <id>` when that extension is disabled; `nimbus extension info <id>` when a revocation or takedown blocks it (re-approving does not clear a block; `info` shows what does); and `nimbus extension install <id>` when a connector that moved to an extension (such as `readwise`) needs an extension that is not installed. A requirement's status describes credentials and approval only, not whether the extension runtime is on: with `[extensions] runtime = false` an extension-owned connector can read connected and still not run. A requirement never stops the install. On a terminal, without `--yes`, the command then offers to walk you through the rest after the JSON summary. It first asks once, `Approve <id> to run now? [y/N]` (or `Approve the <N> new packages to run now? [y/N]`); a no approves nothing and prints the approve commands to run later. A yes asks for each new package through the normal `nimbus extension approve` prompt, so you are asked once per package. Then it asks whether to connect each connector that can be connected interactively. Declining an approval skips the connectors that needed it; if an approval cannot be asked at all (for example the gateway went away), the walk says `could not ask` and stops. With `--yes`, or when stdin or stdout is not a terminal, nothing is asked and the printed commands are yours to run.

**The built-in official registry.** Every release carries one registry, named `nimbus-official`: its
URL and root key are part of the release (root fingerprint `6fb9beb2cf6bdc748c72c03b30b83a9a`). It is
not in `nimbus registry list`, and you do not add it. A bare `nimbus extension install <id>` searches
your registries plus this one, so `nimbus extension install com.nimbus.readwise` works on a fresh
gateway; `--registry nimbus-official` names it. The name is reserved: `nimbus registry add
nimbus-official ...` is refused (`ERR_REGISTRY_NAME_RESERVED`), and a registry you added under that
name before it was reserved is shadowed by the built-in one. Installing from it still asks the
`extension.install` approval, and running the extension still needs `nimbus extension approve`.
Two behaviours to know:

- **Air gap.** With `[llm] enforce_air_gap` on, a bare install leaves the built-in registry out (it is
  remote and can never be read there), so an id only it carries fails with `ERR_REGISTRY_NOT_FOUND`,
  saying the official registry was not consulted because of `enforce_air_gap`. Naming it with
  `--registry nimbus-official` is refused (`ERR_REGISTRY_UNREACHABLE`, whose message carries
  `ERR_REGISTRY_AIR_GAP`). A dependency that is already installed from the registry its declaration
  names is reused with no request at all; one that would have to be fetched is refused with
  `ERR_REGISTRY_AIR_GAP`, never reported as offline.
- **Plain offline is not air gap.** When the network is down the built-in registry still counts as a
  possible carrier, so a bare install is refused rather than guessed: `ERR_REGISTRY_AMBIGUOUS` when
  another registry of yours could be read (pass `--registry <name>` to say which), and
  `ERR_REGISTRY_UNREACHABLE` when none could.

**Installing from a registry.** If the argument is an existing path it is a local install exactly as above, and `--registry`, `--version` and `--channel` are refused with it. Otherwise it is an extension id, looked up in your registries: an id carried by more than one registry needs `--registry <name>` (`ERR_REGISTRY_AMBIGUOUS`; a registry is never chosen by priority), and so does any bare id while one of your registries cannot be read or fails verification, since it might carry the same id (the error names each failed registry as `unreachable` or `failed verification: <code>`; when no registry could be read at all, the error is the verification code itself, or `ERR_REGISTRY_UNREACHABLE`). `nimbus extension search` is not affected: it lists what it found and names the registries it could not read. An argument that can only be a path (it contains a backslash, begins with a drive letter, `.`, `~` or `/`) but does not exist reports `no such file or directory` rather than being searched for as an id. The version is the newest on the `stable` channel; `--channel beta` takes the newest across stable and beta, and `--version <v>` is exact (its channel is recorded as the source channel).

**What the install approval states.** The `extension.install` approval (local path or registry, in the terminal and in the desktop app) carries `networkReach` and `fileAccess`: the same reach and predicted file outcome `extension info` prints, for the permissions the install would grant, dependencies included. Nothing is installed yet, so the own-files check is skipped and not reported as passed. A grant of a whole drive, the filesystem root, or your home folder or a folder above it is named as such, and `canRunHere: false` is added when a declared path would fail the run approval here, or the sandbox here refuses every child (the later `extension approve` is still the authoritative check).

**What the install approval says about the package.** A registry install's `extension.install` approval (and a local install, which brings only already-installed dependencies and fetches nothing from a registry) also carries `tested`, `history` and `checked`, the same three lines `extension info` prints (below), for the package being installed. When the plan lists more than one package, already-installed ones included, `evidenceScope` says the lines are for the root only (`for <id> only; the other package in this plan is not summarised here`), since a dependency's own lines are not shown. The desktop draws them as `Tested:`, `History:` and `Checked:` under `What is known about it`. They are statements, never a verdict, and nothing in them refuses an install.

The gateway fetches the manifest and package, checks both against the SHA-256 hashes the signed index lists, checks that the manifest's publisher id and key are the ones the index lists, verifies the manifest's Ed25519 signature (I16) against that key, and refuses with `ERR_REGISTRY_PUBLISHER_KEY_CONFLICT` if the Vault already holds a different key for that publisher id. Only then does the `extension.install` approval prompt appear, now also naming the registry and its root-key fingerprint. An id that is already installed is refused (`ERR_REGISTRY_ALREADY_INSTALLED`; use `nimbus extension update <id>` or remove it first), with one exception: a package that is installed only because something depended on it is promoted by an explicit install without fetching anything or asking for approval, when it came from a registry and each of `--version`, `--registry` and `--channel` you name matches the installed copy (`--accept-publisher-key` is ignored), and prints `<id> is already installed (it came in as a dependency); it is now kept even if what needed it is removed.` An extension that declares `dependsOn` has its dependencies resolved and fetched too: a bare range comes from the extension's own registry, an object dependency (`{ range, registry }`) from the registry it names, which must already be one you added (matched by URL, or `nimbus-official`). The gateway builds the whole plan first and asks ONE `extension.install` approval listing every package, its registry, its publisher and the union of permissions; it then installs dependencies before the extension, and if any step fails it removes every extension and install directory the plan created (publisher keys it verified stay trusted in the Vault). A dependency already installed is reused only when it was installed from the same registry. Refusals, all before the prompt: `ERR_DEPENDENCY_REGISTRY_NOT_ADDED` (the named registry is not one of yours; the message gives the `nimbus registry add` command to run, and nothing is added for you), `ERR_DEPENDENCY_REGISTRY_KEY_MISMATCH` (the declaration pins a root-key fingerprint the registry does not have) and `ERR_DEPENDENCY_SOURCE_MISMATCH` (the dependency is installed from a different registry or a local folder). After the install, each dependency that was added prints as the line `+ <id>@<version> from registry <name> (installed as a dependency)`, followed by one `Nothing runs until you approve it:` line naming `nimbus extension approve <id>` for every newly installed package that has code, dependencies first; a starter-pack root is left out (it cannot be approved), and the line is omitted when nothing is left to approve. A starter pack (`kind: "starter-pack"`) installs the same way: one approval lists every member, and the output reads `Installed starter pack <id>@<version>.` followed, when it added something, by `Added <n> package(s) it needs.` A pack has no code, so it is never approved to run (`nimbus extension approve <pack>` is refused with `ERR_EXTENSION_STARTER_PACK` and prints the approve command for each of its code members), installing it approves none of its members, and the post-install walk offers to approve only the members that have code. A pack from a local folder must use the manifest name `nimbus.extension.json`. `--yes` and `--publisher-key` are refused for a registry install, which is always confirmed by the owner's approval prompt (answered interactively, or through `NIMBUS_SCRIPT_CONSENT_SOURCE` for scripted use). A registry install still does not run anything: `nimbus extension approve` is a separate step.

**Refusals that say what happened.** A directory left by an earlier failed install reads `a directory from an earlier failed install is in the way at <dir>; remove it and retry`. Installing from a local path an id that is already installed reads `<id>@<version> is already installed; remove it first (nimbus extension remove <id>) to reinstall it` (no prompt is raised). If a failed install cannot fully undo itself, the refusal ends with a space and `(rollback incomplete: <path or id>, …)` naming what was left, and the gateway logs each failed step. A failed `nimbus extension update` or `downgrade` whose rollback left something behind prints it on its own indented line after the failure, `detail: rollback incomplete: <path or id>, …`, and the gateway logs each failed step there too.

**Approval is the gateway's, not the CLI's.** Before anything is copied, fetched or recorded, the gateway resolves the install plan and asks you to approve it through its HITL gate (action type `extension.install`): the extension's id and version, the source path, the publisher id and a fingerprint of its key as the manifest *claims* them, the declared permissions, and every package the install adds, dependencies included. The publisher signature is still verified after approval, and a failure there rolls the whole install back. On a TTY the prompt is interactive; `--yes` approves it on your behalf and echoes what it approved to stderr; without a TTY and without `--yes` the command refuses. A declined or timed-out approval installs nothing.

Install also records a digest of **every** file in the installed package (`tree_digest`), not only the manifest and entry file. The extension runtime re-checks it before every spawn.

An approval (`nimbus extension approve`) records what may run. The extension starts on first use, not at approval time and not at gateway boot.

The runtime is controlled by `[extensions] runtime` in `nimbus.toml` (default `true`). Set it to `false` to run no extension at all: nothing spawns, and `nimbus extension approve` refuses with `ERR_EXTENSION_RUNTIME_DISABLED`. The switch is read once, when the gateway starts: changing it takes effect only after a gateway restart. A demo-rooted gateway (`--demo`) runs none either.

Under a signed org policy that sets a connector allowlist, an approved extension runs only if its `ext_` service id is on that list; otherwise every start, and every listing of an already-running extension, refuses `ERR_EXTENSION_RUN_POLICY` (a running child is stopped). The allowlist must name the `ext_` id itself: the mesh's catalog filter applies to first-party connector ids only. `[extensions] update_check_interval_hours` (default 24, range 1..168) is unrelated and controls the auto-update poll. `[extensions] trust_check_interval_hours` (default 1, range 1..24) controls the trust feed poll (see [Trust Feed](#the-trust-feed)).

---

**Publisher key changes (registry installs).** When the registry names a key for the publisher that differs from every key this machine trusts, the install proceeds only if the publisher signed a rotation to it from a trusted key (one chain, through no revoked key) or Nimbus verifies the publisher with it; the prompt then says so. Otherwise it is refused before you are asked (`ERR_REGISTRY_PUBLISHER_KEY_CONFLICT`, naming the new fingerprint). `--accept-publisher-key <fingerprint>` installs anyway, only for exactly that fingerprint, and the prompt states `publisher key CHANGED from … to …, not vouched for by any rotation or by Nimbus`. A revoked key is never accepted.

## `nimbus extension rehash <id> [--yes]`

Adopt the files currently under an installed extension as trusted, by recording their digest. Use it for an extension installed before the digest existed (schema V66), or after crash recovery promoted a previous version, both of which leave the digest empty.

It is gated exactly like an install: the gateway shows the new digest and the one it replaces, and stores nothing unless you approve. It **refuses without asking** when the extension's manifest or entry file no longer match their install-time hashes, because that is tampering or a half-applied update rather than something to adopt (reinstall instead), and it refuses if the files change while the approval is pending. An unchanged tree reports `unchanged` and does not prompt.

```bash
nimbus extension rehash com.example.notion
nimbus extension rehash com.example.notion --yes
```

---

## `nimbus extension approve <id> [--model] [--network <a,b|none>]`

Approve an installed extension to **run**, with the exact bytes and grants you are shown. This is a second approval, separate from the install one: install says "keep this package on disk", approve says "this code may run with these grants". It is asked through the gateway's HITL gate under action type `extension.run`.

It is **TTY only and has no `--yes`**: a person must answer at a terminal, and `NIMBUS_SCRIPT_CONSENT_SOURCE` cannot answer it. The prompt shows the extension id and version, the publisher key fingerprint (or `unsigned`), the tree digest, the `ext_` service id the extension would run under, the resolved network hosts and read/write paths, and the read-only paths the runtime adds on its own. A `networkAccess` line says what the network grant reaches on this machine, from the sandbox's live posture: "network access to …" only where the sandbox limits the extension to those hosts, a wider statement where it cannot (Windows, macOS ports, Linux without the helper), and "not known here" if no sandbox could be asked (the same wording as the migration prompt). A `fileAccess` line says what the path grants do here, including a grant of your whole home folder.

```bash
nimbus extension approve com.example.notion
```

The gateway refuses **without asking** when any of these hold:

- `Extension not found` (JSON-RPC `-32602`; the wire carries this bare message, not an `ERR_` code) — no such extension.
- `ERR_EXTENSION_RUN_DISABLED` — the extension is disabled.
- `ERR_EXTENSION_RUN_UNVERIFIED` — the manifest or entry file no longer matches its install-time hash, or the startup signature check disabled it.
- `ERR_EXTENSION_RUN_NO_DIGEST` — no tree digest is recorded (run `nimbus extension rehash` first).
- `ERR_EXTENSION_RUN_TREE_CHANGED` — the files on disk no longer match the recorded tree digest.
- `ERR_EXTENSION_GRANT_PATH_RELATIVE` / `ERR_EXTENSION_GRANT_PATH_MISSING` — a declared read/write path is relative, or does not exist (an install path that does not resolve counts as missing).
- `ERR_EXTENSION_GRANT_PROTECTED` — a declared path resolves, after symlinks, into a Nimbus-protected location such as the data directory.
- `ERR_EXTENSION_GRANT_SELF_WRITE` — a declared write path covers the extension's own install path, which would let it rewrite its own code.
- `ERR_EXTENSION_SERVICE_ID_INVALID` / `ERR_EXTENSION_SERVICE_ID_COLLISION` — the manifest id cannot be turned into a valid `ext_` service id, or another extension already holds it.
- `ERR_EXTENSION_GRANT_NETWORK_UNDECLARED` — `--network` named an entry the manifest does not declare; narrowing can only remove.

After you answer, two further refusals can occur: `ERR_EXTENSION_RUN_NOT_APPROVED` (you declined, or the prompt timed out) and `ERR_EXTENSION_RUN_CHANGED` (the row was disabled, removed, re-versioned, rehashed or re-pathed, the files changed, the declared paths no longer resolve identically (or the network shown is no longer within what is declared), or another extension was granted a colliding service id while the prompt was open). Either refusal writes no new grant, but it does not remove an approval you gave earlier: a previously stored grant stays in place until you run `nimbus extension revoke <id>`.

Approving again after an update (new version or digest) prompts again and replaces the grant, keeping the original service id.

**Blocked extensions (I48).** When a publisher key is revoked, or an extension is taken down, by Nimbus, by the publisher or by the maintainer of the registry the extension came from, the extension stops: a running copy is stopped, you get one notification, and it is refused at every start (`ERR_EXTENSION_KEY_REVOKED` / `ERR_EXTENSION_TAKEN_DOWN`). Approving it again is the only way to run it anyway. The prompt then lists each block (`trustBlocks`: kind, issuer, registry, reason, date), and your approval records exactly those. A block published later stops it again until you approve again. An approval can only resume code already installed: installing or updating to a blocked version stays refused.

**Sync.** An extension whose manifest declares a `sync` block starts syncing into the index once approved: it is registered with the sync scheduler under its `ext_` id (or the legacy connector id it is bound to), runs on the manifest's interval, and appears in `nimbus connector list` and `status`. It never syncs while a credential it declares is unset (`nimbus extension credential set`). An update leaves the grant naming the old version, so sync stops and the connector shows paused with `updated to <version> — run nimbus extension approve <id> to resume sync`; approving again resumes it. If the sync the approval registered comes up paused anyway (for example, no sandbox helper is installed), `approve` says so on a second line — `<id>: approved, but sync is paused: <reason>. Run nimbus connector status <service> for details.` — naming the service the sync actually runs under; the approval itself still succeeded.

**`--network <a,b|none>`** (invariant I52; also written `--network=<a,b|none>`) grants only the listed entries of the network the manifest declares, or no network at all with `none`; the file grants are unchanged. Each entry must name a declared one: case, a trailing dot and the default port 443 do not matter (`API.example.com` and `api.example.com:443` both name a declared `api.example.com`), and anything else refuses before the prompt (the refusal quotes the entry with any control or invisible character shown as `?`). The flag given twice, in either form, refuses before anything is sent: `--network was given more than once; give it once.` So does a missing value or an empty entry. The prompt shows the narrowed `network`; when it removes something, it also shows everything declared as `declaredNetwork` and `networkNarrowed: true` (a list naming every declared entry is not a narrowing and shows neither). The output adds `network: <list|none>`. The stored grant must stay a subset of what the manifest declares: every start checks it, and a grant that is not refuses `ERR_EXTENSION_RUN_CHANGED`. Every approval states the whole grant, so approving again without `--network` grants everything declared again. A migration never narrows, and a delegate never approves one.

An update leaves a narrowed grant stale like any other, and the update's approval says so: its `runGrantNote` adds `The earlier network narrowing is not carried over: the new approval starts from everything the new version declares.` The next `approve` asks over the new version's whole declared network unless you pass `--network` again.

**`--model`** also offers the extension's tools to the model in `nimbus ask` (and the desktop app), named `ext_<id>__<tool>`, for you as the local owner only — each call still raises the I42 approval prompt. Every approval states the whole grant: running `nimbus extension approve <id>` again without `--model` prompts and turns model access off — including the re-approval an update needs, so pass `--model` again then to keep it (`nimbus doctor` names those extensions). The prompt and the output both show the setting (`model access: on|off`), and `nimbus extension info` shows `model: yes|no`. An extension whose files changed since the approval, or that failed its signature check, is not offered. A signed org policy with `user_mcp_model_access = false` stops it being offered (the grant itself is kept and takes effect again if the policy is lifted).

```bash
nimbus extension approve com.example.notion --model
```

---

## `nimbus extension revoke <id>`

Withdraw a run approval. It is not gated, since it only narrows what may happen, and it is idempotent: revoking an extension with no approval reports that and exits normally. A running extension is stopped first, then its per-spawn copies are deleted. Its sync stops; what it already synced stays in the index until `nimbus extension remove`. An unknown id is refused with `Extension not found` (JSON-RPC `-32602`).

```bash
nimbus extension revoke com.example.notion
```

---

## `nimbus extension credential set <id> <name>` / `nimbus extension credential status <id>`

Store a credential an approved extension declares in its manifest (`credentials`), or see which of them are set. `set` reads the value from a hidden prompt at a terminal, or from stdin when stdin is not a terminal (one trailing newline is dropped) — **never from the command line**, and a value passed as an extra argument is refused. The gateway looks up where the credential lives from the extension's run approval (`nimbus extension approve`), so you name the credential, never a Vault key, and asks you to approve the write once, under the `vault.set` action type; the prompt shows the extension id and the credential name, never the value. With stdin piped, that prompt cannot be answered at the terminal, so `set` refuses unless `NIMBUS_SCRIPT_CONSENT_SOURCE` names a consent script.

```bash
nimbus extension credential set com.example.reader token
printf '%s' "$READER_TOKEN" | NIMBUS_SCRIPT_CONSENT_SOURCE=./consent.jsonl nimbus extension credential set com.example.reader token
nimbus extension credential status com.example.reader
```

The credential takes effect the next time the extension starts: if it is running, `set` stops it, and its next use starts it again with the new value. `status` prints `<name>: set` or `<name>: not set` for each declared credential (a blank value counts as not set) and never prints a value.

Refusals: `Extension not found` (JSON-RPC `-32602`); `ERR_EXTENSION_CREDENTIAL_NO_GRANT` (no run approval yet — run `nimbus extension approve <id>` first); `ERR_EXTENSION_CREDENTIAL_UNKNOWN` (the approval declares no credential by that name); `ERR_EXTENSION_CREDENTIAL_BLANK` (an empty or whitespace value, refused before you are asked); `ERR_EXTENSION_CREDENTIAL_GRANT_INVALID` (the stored approval is unreadable, or names a Vault key that is neither the extension's own nor the existing connector key it was approved to reuse — approve again). After you answer: `ERR_EXTENSION_CREDENTIAL_NOT_APPROVED` (you declined), `ERR_EXTENSION_CREDENTIAL_CHANGED` (the approval was revoked or replaced while the prompt was open) and `ERR_EXTENSION_CREDENTIAL_WRITE_FAILED` (the Vault refused the write); none of them writes anything. Both commands are backed by CLI-only, LAN-forbidden IPC methods; `set` is also refused in a demo root (`--demo`).

---

## `nimbus extension list [--tree] [--json]`

List installed extensions with their status (`enabled` / `disabled` / `disabled (signature)`).

`list` also shows a **Run** column and `info` a `Run:` line, and `--json` output carries `runState` and `runGrant`. `runState` is one of `disabled`, `blocked` (a revocation or takedown applies that your approval did not acknowledge; `blockedBy` lists them and `info` prints one `Blocked:` line each), `no_grant`, `grant_stale` (an approval exists but the version or tree digest has since moved), `ready`, `running` or `pack` (a starter pack, which has no code to run; the Run column reads `pack (no code)`; `nimbus doctor` does not warn that it is unapproved, but does report it when `blockedBy` is not empty, and `info` on a blocked pack never suggests approving it). `ready` means the approval matches the version and tree digest recorded on the extension's row; `list` and `info` compare those records and do not re-hash the files on disk. `running` means the gateway currently holds a live child for the extension. Disabling, revoking or removing an extension stops a running child. `ready` describes the approval, not the gateway: it can show while the runtime is off (`[extensions] runtime = false`) or on a demo-rooted gateway, where nothing will start; the first `nimbus connector tools|call` then says why.

`disabled (signature)` means the Gateway hard-disabled the extension at startup because its Ed25519 manifest signature did not verify (I16) — it is **not** the same as an extension you disabled yourself. Such a row is bold red on a TTY and carries an annotation line naming the machine-readable reason:

```text
  com.example.notion@2.0.0 [signature: signature_failed]
```

The four reasons are `publisher_key_missing`, `publisher_key_mismatch`, `signature_failed` and `signature_malformed`. Run `nimbus extension info <id>` for the remediation — the remedies differ (a key problem is fixed by removing the extension and reinstalling it — from its path with `--publisher-key <path>` for a local install, or with `--registry <name>` for a registry-sourced one, whose registry supplies the key; a signature problem is not). Separately, `(unsigned)` in the **Publisher** column means the manifest declares no publisher at all, which is the normal state of an unsigned extension and says nothing about verification having failed (it read `(unverified)` before trust layer PR 3c; that word is now reserved for the verified-publisher badge). A publisher Nimbus verified carries `✓ @<github handle>` after its id, and `--json` carries `verifiedPublisher` (`{ github, verifiedAt }` or `null`). **Verified publisher** (trust layer PR 3c, spec R6): shown exactly when the CURRENT Nimbus verification of the publisher lists the key that verified (or, for a registry entry, would verify) the code, and that key is not revoked here (a registry-carried revocation removes it only for that registry's copies). Nothing is refused or warned about beyond the label. The verification comes from the Nimbus trust feed (and the snapshot of it baked into each release), so a publisher shows as verified only once Nimbus has verified it there. A local-path install never carries the badge: its manifest signature does not bind its code (owner ruling 2026-10-27).

`--json` items carry `orphaned: true` on a package that was installed only as a dependency and that nothing needs now (for example after an interrupted update); it is never removed for you, and `nimbus doctor` names the `nimbus extension remove <id>` command.

`list` asks `extension.audit` (no id) after `extension.list` and, for an extension whose observed network went beyond what it declared, prints one more line, indented two spaces: `<id>@<version> [network: <n> undeclared name(s) refused]` on Linux, `<id>@<version> [network: <n> unmatched address(es)]` on Windows and macOS; `--json` carries `networkFindings` (`{ kind, count }` or `null`) on each item. `nimbus doctor` prints one `[warn] Extensions: <id> <version>: …` line per such extension (exit code 1) with the count only, never a name, and points to `nimbus extension audit <id>`. Both stay quiet on a gateway without `extension.audit`. These are findings only: nothing is blocked, revoked or scored.

`--tree` — print an ASCII dependency forest of installed extensions with their forward-dep edges; cycle-safe; NO_COLOR-aware (T2 PR 4).

```bash
nimbus extension list
nimbus extension list --json
nimbus extension list --tree
```

---

## `nimbus extension info <id> [--deps] [--registry <name> | --remote] [--json]`

Show details for an installed extension (with `--registry` / `--remote`: an extension in a registry, including a `Provenance:` line — "Provenance verified by <registry>: built from <owner/repo> at <commit> by <workflow>" for the newest version when the registry recorded a build attestation and the signed manifest names the same repository, else `Provenance: none`). `--deps` appends a Dependencies section showing forward deps (extensions this one requires) and reverse deps (extensions that depend on this one) from the `extension_dependency` table (T2 PR 4).

When the extension was hard-disabled by the startup signature check (I16), the `Enabled:` line names the reason and the remediation follows below it:

```text
Enabled:   no  (signature verification failed: publisher_key_missing)
…
Extension com.example.notion v2.0.0 failed signature verification at startup (publisher_key_missing) and was disabled.
No publisher key is cached for it. Remove it and reinstall: nimbus extension remove com.example.notion, then reinstall it from its path with the publisher's key: nimbus extension install <path> --publisher-key <path>
```

A signed extension's `Publisher:` block ends with `Verified publisher: @<handle> (verified <date>)` or `Unverified publisher`; an extension with no publisher prints `Publisher: (unsigned)`. The same `verifiedPublisher` field is in `--json`, and the remote form (`--registry` / `--remote`) prints the same line for the entry's key.

For an extension installed from a registry the reinstall line names that registry instead (`nimbus extension install com.example.notion --registry <name>`), since the registry supplies the publisher key and `--publisher-key` is refused there.

An installed extension that declares `requires.connectors` also prints a `Requires:` block in the same one-line-per-connector form as `Needs:` above (`requires` in `--json`, with each connector's `state`, `owner`, `fix`, `interactive` and `requiredBy`). `nimbus extension list --json` carries the same `requires` on each item. (Both ask the gateway with `includeRequires: true`; without it `extension.info`/`extension.list` leave `requires` out and read nothing from the Vault.) The block is left out when the gateway has no Vault or the installed manifest cannot be read.

An installed extension's `info` also prints two lines under its publisher block, `Reach on this machine:` (what the sandbox here does with the declared network hosts: the hosts only where it can limit the extension to them, otherwise a wider statement, `will not start here: <reason>`, or `not known here`) and `Files:` (what each declared read and write path does here, including a grant of a whole drive, your home folder or a folder above it), followed by the `Network isolation:` line. They are the `access` field in `--json` (`networkReach`, `reachKind`, `fileAccess`, `canRunHere`, `checked`, which is true only when every path was checked). A network or device path (on Windows one beginning with two slashes of either kind; on Linux and macOS one under `/net`, the `-hosts` automount root) is never touched by this preview: it reads `<path> (network or device path, not checked here)` and makes `canRunHere` null, unless the sandbox or another path already refuses, which makes it false. `extension approve` still resolves such a path, so this removes the touch before consent, not the one at approval. `canRunHere` is `false` when a declared path would fail the run approval here, or when the sandbox here refuses every child (`reachKind` is `refused`, the `will not start here` reach); it is `null` when a path was not checked, and otherwise `true`. `true` means only that nothing the preview checked would stop the run: it is not a promise, and remote `info` (`--registry`, `--remote`) skips the own-files check because nothing is installed. A gateway too old to send `access` prints neither line. `Files:` is a prediction made with the same path check `extension approve` makes; a path can change before you approve, and the approval's check stays authoritative.

```bash
nimbus extension info com.example.notion
nimbus extension info com.example.notion --deps
nimbus extension info com.example.notion --deps --json
```

With `--registry <name>` (or `--remote` to look in every added registry) the command describes a registry entry instead of an installed extension: its publisher id and key fingerprint, every version with channel, publish time and package size, and the newest version's declared permissions. The same `Reach on this machine:` and `Files:` lines for that version print first, above the publisher block (`access` on that version in `--json`). The remote form describes a package that is not installed, so it skips the check that a write path overlaps the extension's own files, and never reports it as passed. The permissions come from the version's `manifest.json`, whose hash is checked against the signed index before it is read (`ERR_REGISTRY_HASH_MISMATCH` otherwise). An id carried by more than one registry is `ERR_REGISTRY_AMBIGUOUS` (exit 1, naming each registry) until `--registry` picks one. Plain `info <id>` is unchanged. Under each version a second line gives its quality: `quality N/100 (measured by <registry>)` when the registry's CI ran the version's eval suites and signed the score into its index (see [registry-hosting.md](../registry-hosting.md#eval-scores)), or `not evaluated` when it carries no score. A score the index carries in a malformed shape also prints `not evaluated`, never an error; `--json` carries each version's `quality` (`{ score, cases, passed }` or `null`) and, for a malformed one, `qualityInvalid` with the reason (at most 200 characters). The score is the registry's measurement, signed by its root key, not the author's claim; `nimbus eval --package <dir>` measures a package locally.

**Baseline, Tested, History and Checked.** `info --registry/--remote` prints four evidence lines before `Versions:`, in this order: `Baseline:`, `Tested:`, `History:`, `Checked:` (`evidence` in `--json`, each with a `state` and the `text` printed; `evidence.baseline` is the new one, and an older gateway sends none, so the CLI prints no `Baseline:` line then). `Tested:` describes the newest listed version, `History:` every version the index lists, and `Checked:` any checks the registry publishes. The newest listed version can be a beta that a plain install would not take, so a line above `Reach on this machine:` and `Files:` says which one the evidence, reach and files describe: `Evidence for 2.0.0-beta.1 (newest listed, channel beta):` (`evidenceFor: { version, channel }` in `--json`; an older gateway sends none and the line is absent). `extension search` still offers the newest stable version first. `Tested:` reads `<passed> of <cases> cases passed (<score>/100), tests by the publisher, measured by <registry>` when that registry signed an eval score for the version into its index (`; tests ran with no network` is appended when the extension declares a network host), `not evaluated` when the entry carries no score, `not evaluated (the registry's score for this version is malformed)` for a score in a malformed shape (the reason stays in `--json`'s per-version `qualityInvalid`, never in a printed line), and `not evaluated (a starter pack runs nothing)` for a pack. The counts are of the publisher's own tests, as the registry signed them; the official scoring action runs them with no network, and the client sees only the signed number. They say how many of the author's cases passed, not that the extension is correct or safe. Until a registry publishes scores, which no live registry does yet, every owner sees `not evaluated`. `History:` reads `first published <date> (<n> days ago) · <n> versions (recorded by <registry>)` from the `publishedAt` times the signed index lists, so it is what that registry records, not the package's whole life elsewhere. `Checked:` is described in the next paragraph. Every measured line names the registry that signed it, taken from the registry's own name. There is no combined score and no risk label, and no threshold: the lines state facts.

**Checked.** `Checked:` states what the registry's own signed `liveness.json` says about the version shown (see [registry-hosting.md](../registry-hosting.md#liveness-checks)). The registry measured it; Nimbus measured nothing. The file is fetched only by `info --registry/--remote` and the registry install approval, only after the pinned index verifies, and every failure to get or verify it reads `no checks available`. The texts are:

- `no checks published`: the registry's index names no liveness key. `no checks published for this version`: the file has no entry for this version (an entry for another version is never shown). `no checks published (from a local folder)` for a local install. `not checked (a starter pack runs nothing)` for a pack.
- `no checks available`: the file could not be fetched (including a 404: the index names a key but no file is published yet), was refused (air gap, the 10 second deadline, a bad signature, a lower sequence or different content at an accepted one), or this version's entry is malformed. It blocks nothing.
- A checked version reads `<parts> (checked <date>, <n> days ago, with Nimbus <version>, by <registry>); does not prove the service's API is unchanged`. The parts, in this order and each only when the registry recorded it: `<n> of <m> declared hosts answered` or `no declared host answered`; `tests: <passed> of <cases> cases passed` or `tests could not be run (run failed)`, `(run timed out)`, `(no sandbox)`; and the baseline wording used on the `Baseline:` line, such as `starts and lists 3 valid tools`. A check older than 14 days adds `, stale` after the age.

`evidence.checked` in `--json` carries the same `state` and `text`. A host answering means the registry's check reached the host; it does not say the service's API is the same as when the package was published. A registry made with `nimbus registry maintain init --github` now has a workflow that produces `liveness.json`, and the official registry has that workflow too, but it publishes nothing until its owner's one-time setup is done, so until a registry signs one every owner sees `no checks published`. The safety rule is invariant I51 in [SECURITY-INVARIANTS.md](../security-invariants/i51-liveness-evidence.md#i51--a-registrys-liveness-and-baseline-evidence-is-shown-never-acted-on).

**Baseline.** `Baseline:` is what a registry's score job saw when it started the version's server, up to twice, with no network and no credentials, and listed its tools: `starts and lists 3 valid tools (checked by <registry>)`, `starts and lists no tools (checked by <registry>)`, `did not start or answer a valid tool listing when checked offline with no credentials (checked by <registry>)`, `did not answer a tool listing in time when checked offline with no credentials (checked by <registry>)`, or `lists 2 tools, at least one without a valid name or input schema (checked by <registry>)` (`lists 1 tool, without a valid name or input schema` for one tool). Without a baseline it reads `no baseline check published`, `no baseline check (the registry's record for this version is malformed)` for a malformed record, or `not run (a starter pack runs nothing)`. "Valid" means the structural checks and nothing more: a tool name of 1 to 128 characters with no whitespace, and an `inputSchema` object that is well formed in shape (`type: "object"`, `properties` an object of objects or booleans, `required` an array of strings). The schema is not compiled. A pass does not say what any tool does, and because the check runs with no network it says nothing about the service the extension talks to. The baseline never changes the `Tested:` score and never blocks an install. No live registry publishes a baseline yet, and one reaches owners only from the next version a registry signs with a release that carries it, so until then every owner sees `no baseline check published`. Limits: Mastra drops a tool with an empty name before the check sees it. A tool with no `inputSchema` makes the whole listing fail, and so does the client's own parsing of a non-array `required` or a `type` other than `"object"`, so each of those reads as `no-listing`. A duplicate name is invisible: the client keeps only the last tool of that name, so the check sees only the tools the listing kept. `no-listing` is the `did not start or answer a valid tool listing` line. A run where no child could start would record that failure on a good version, so a registry's job summary says to check the sandbox setup whenever a baseline reads `no-listing`.

**License and Funding.** `info` prints a `License:` line and a `Funding:` block (`license`, `funding` and, when a field is malformed, `licenseInvalid` and `fundingInvalid` in `--json`). `License:` reads the SPDX expression the manifest declares, `License: not declared`, or `License: (invalid, ignored)`. `Funding:` reads `Funding: none`, `Funding: (invalid, ignored)`, or `Funding:` followed by one numbered line per link, `<n>. <label> <url>` indented two spaces (the label is optional). These are the author's own statements, copied from the manifest: Nimbus checks only their shape, never that a link goes anywhere or that a license is true. A local `info` reads the installed manifest after its hash check, so a manifest edited since the install shows nothing for either field. `--registry` / `--remote` reads the hash-checked manifest of the newest LISTED version, the same version every other remote field in that output describes. See [Manifest fields `funding` and `license`](./extension-authoring.md#manifest-fields-funding-and-license) under `publish`.

Plain `info <id>` for an installed extension starts no registry read. A local install prints the same lines with `not run (from a local folder)`, `not evaluated (from a local folder)` and `none (from a local folder)`; one installed from a registry prints one line, `Baseline, tested, history, checks: read from <registry>: nimbus extension info <id> --registry <registry>`, naming the registry the extension came from, since the index is not on hand (`evidenceIn` in `--json`; `evidence` for a local install). A CLI and a gateway of different ages stay honest: the CLI prints only the text the gateway sent and never works a line out itself.

## `nimbus extension search <query> [--json]`

Searches every added registry (`nimbus registry add`) for extensions whose id, name or publisher id contains `<query>`, case-insensitively. Each registry's freshly verified index is read concurrently; results are tagged with their registry and show the latest stable and beta versions. A registry that cannot be read does not fail the search: after the table, one line `registry <name>: <error>` is printed per such registry. The name shown is the newest version's name. The built-in official registry (`nimbus-official`) is not searched: it is not one of the registries you added, so `nimbus extension search readwise` finds nothing until you add a registry that carries it. Install an official extension by id instead: when `nimbus extension install <name>` finds no registry carrying `<name>`, the error lists close ids from every registry it read, the official one included (`nimbus extension install readwise` answers `did you mean com.nimbus.readwise (nimbus-official)?`).

A **Verified** column shows `✓ @<handle>` for a publisher Nimbus verified and `-` otherwise (`verifiedPublisher` in `--json`). **Verified publisher** (trust layer PR 3c, spec R6): shown exactly when the CURRENT Nimbus verification of the publisher lists the key that verified (or, for a registry entry, would verify) the code, and that key is not revoked here (a registry-carried revocation removes it only for that registry's copies). Nothing is refused or warned about beyond the label. The verification comes from the Nimbus trust feed (and the snapshot of it baked into each release), so a publisher shows as verified only once Nimbus has verified it there. A local-path install never carries the badge: its manifest signature does not bind its code (owner ruling 2026-10-27).

A **Quality** column shows `N/100` for the offered version (the newest stable, else the newest beta, else the newest version) when its registry signed an eval score for it, and `—` otherwise; `--json` carries `quality` (`{ score, cases, passed }` or `null`, also `null` for a malformed score).

A result whose publisher key is revoked, or whose newest version is taken down, shows `[blocked]` after its name (`blocked: true` in `--json`). Installing a blocked version explicitly (`--version`), or any version under a revoked key, is refused (`ERR_EXTENSION_KEY_REVOKED` / `ERR_EXTENSION_TAKEN_DOWN`) before you are asked anything. A plain `install <id>` still succeeds when an older version is clean: it picks the newest version nothing blocks, and an update is never offered to a blocked version. Before a registry install or an update apply, the gateway tries to refresh the trust feed. If it cannot, the install prompt says how old the feed is.

```bash
nimbus extension search notion
nimbus extension search acme --json
```

---

## `nimbus extension enable <name>` / `disable <name>`

```bash
nimbus extension enable nimbus-notion
nimbus extension disable nimbus-notion
```

---

## `nimbus extension audit [<id>] [--json]`

Show what an installed extension was seen to do on the network on this machine, next to what it declared. It reads local observation only, for the installed version; nothing leaves the machine and nothing is fed into any score. With an id it reports that extension, and an unknown id fails with `Extension not found`. With no id it reports every installed extension, one block each, separated by a blank line; with none installed it prints `No extensions installed.`

On Linux, when the extension ran behind the per-host forwarder:

```text
com.example.notion 1.2.0   observed 3 run(s) over 2 day(s), on this machine only
Network   declared api.notion.com:443, files.notion.com:443
  used      api.notion.com:443 (12 connection(s))
  not seen  files.notion.com:443
  refused   tracker.example (2 lookup(s))
  more not shown: 4
At least these. Short connections can be missed, and "not seen" does not mean not used.
File access is not observed.
```

`used` lists declared hosts the child connected to; `not seen` lists declared hosts with no connection seen; `refused` lists lookups the wrapper refused. A refused line prints `name:port`, and the port is omitted when it is 0. It can be a declared host (the wildcard pool was full, or no allowed address) as well as an undeclared name. `more not shown: N` counts entries dropped by the bounds. A run observed for a whole day stops writing at 1440 window files, and the report then adds the indented line `observation stopped after one day in at least one run` under the `Network` line(s). A declared host with no port is shown as `host:443`, normalised as the forwarder plans it (lowercase, no trailing dot). Names come from the child and are shown with anything outside letters, digits, `.`, `_`, `-` replaced by `?`.

On Linux, when the network was not observed, the line says why. An extension that declared no network needs no forwarder, and its line is `Network   declared nothing`. One that declared hosts but ran with no sandbox helper found (the whole-network fallback) has no network filter to observe through:

```text
com.example.notion 1.2.0   observed 3 run(s) over 2 day(s), on this machine only
Network   not observed: this run had no network filter (no sandbox helper)
At least these. Short connections can be missed, and "not seen" does not mean not used.
File access is not observed.
```

On Windows, the wrapper polls the TCP connections of the extension's AppContainer; on macOS, those of its process tree. A connection to an address that one of the declared hosts resolved to is `used` for that host; any other address is printed as an address, never as a name:

```text
com.example.notion 1.2.0   observed 3 run(s) over 2 day(s), on this machine only
Network   declared api.notion.com:443, files.notion.com:443
  used      api.notion.com:443 (12 connection(s))
  not seen  files.notion.com:443
  unmatched 104.20.23.154:443 (2 connection(s)): an address we could not match to a declared host
  unmatched [2001:db8::1]:443 (1 connection(s)): an address we could not match to a declared host
At least these. Short connections can be missed, and "not seen" does not mean not used.
File access is not observed.
```

macOS prints the same lines (there is no `refused` line on either OS: no lookup passes through the wrapper there):

```text
com.example.notion 1.2.0   observed 1 run(s) over 1 day(s), on this machine only
Network   declared api.notion.com:443, files.notion.com:443
  not seen  api.notion.com:443
  not seen  files.notion.com:443
  unmatched 17.253.144.10:443 (3 connection(s)): an address we could not match to a declared host
At least these. Short connections can be missed, and "not seen" does not mean not used.
File access is not observed.
```

An IPv6 address is printed in brackets, `[addr]:port`. An `unmatched` line is not a claim that the extension reached an undeclared host: it is an address the wrapper could not match, which includes an address a declared host resolved to only outside the wrapper's own lookups (it resolves each declared name at start and every 60 s). The reverse also holds: an undeclared name that shares an address with a declared host reads as that declared host. Bounds: [`sandbox.md` section Observation](../sandbox.md#observation).

On Windows and macOS, an extension that declared no network is `Network   declared nothing`. One that declared hosts but has no observation says `Network   not observed: no connection table was read in these runs` (the wrapper could not open the connection table and printed why to its stderr, or the runs came from a Nimbus that did not observe on that OS yet).

**Warnings.** The same observation raises a warning in three places, from the same finding: `nimbus doctor`, `nimbus extension list` (see there) and one OS notification. A finding is, on Linux, a refused lookup of a name the extension did not declare ("it tried and was refused"), and on Windows and macOS an `unmatched` address ("it connected to an address we could not match to a declared host", which may be a declared host's rotated address). The notification is at most one per extension and version per 24 hours, whatever the number of findings, and only for the installed version. Linux: title `Nimbus: <id> was refused an undeclared network lookup`, body `<n> undeclared name(s) were looked up and refused. Run nimbus extension audit <id>.` Windows and macOS: title `Nimbus: <id> connected to an address not matched to a declared host`, body `<n> address(es) could not be matched to a declared host. Run nimbus extension audit <id>.` It repeats only when a finding stayed active (a newer observation window touched it) and 24 hours have passed since the last one; an update to a new version starts clean. If the notification service is unavailable the failure is ignored. The operating system allows at most 5 notifications a minute, so when more than five extensions are due in one pass some toasts may not show, while each still counts as notified for 24 hours; `nimbus doctor` and `nimbus extension list` always show every finding. There is no setting that turns the warnings or the notification off. They change no enforcement, grant, approval or score, and nothing leaves the machine.

**Declared, approved, and the narrowing offer.** `declared` is what the verified installed manifest declares (read through the same hash-checked reader the approval uses), not the run grant. When the manifest cannot be read and verified, the report uses the grant's list and says so with an indented line, `declared  read from the run grant: the installed manifest could not be read and verified`. When the owner narrowed the grant (`nimbus extension approve <id> --network`, I52), an indented line follows the `Network` line, `approved  <list> (narrowed from what it declares)` (`no network` for an empty one). A host removed by narrowing is still declared, so the child trying it is not a finding.

With enough evidence the report may then offer a narrower grant. It never applies one; only the owner's approval does. The evidence must be observed (`networkObserved`) for the installed version, over at least 5 runs spanning at least 7 days, with nothing dropped and no run stopped at the one-day bound. What is offered is only what the OS's sandbox enforces: on Linux, the declared `host:port` entries no connection was seen to; on macOS, every entry on a port no seen connection (used or unmatched) used, and only if at least one port goes; on Windows, no network at all, and only when no connection of any kind was ever seen. What the evidence keeps is then limited to what is approved now, and the offer exists only when that removes something: it is never equal to or wider than the current grant, so an already narrowed grant is offered only a further narrowing, and a host seen used before you narrowed it away is never offered back (nor does it stop a later offer). The `--network` list names the manifest's own entries, exactly what the approval accepts:

```text
Offer: narrow the network grant to api.notion.com (files.notion.com:443 not seen in 6 run(s) over 9 day(s) on this machine).
  If the extension does use it rarely, that feature will fail.
  To apply: nimbus extension approve com.example.notion --network api.notion.com
```

`--json` carries `declaredFrom` (`manifest` or `grant`), `approved` (absent with no grant), `narrowed` and `offer` (`{ keep, remove, runs, days }` or `null`).

An extension that has not run yet prints `<id> <version>   not observed yet` instead of the first line, and no `Network` line. `--json` prints the `extension.audit` result (the same sanitised names, plus `unmatched`, whose `destination` is the IP literal as recorded, without brackets). Bounds and the channel: [`sandbox.md` section Observation](../sandbox.md#observation). The method is refused over LAN and is not on the desktop allowlist.

```bash
nimbus extension audit
nimbus extension audit com.example.notion
nimbus extension audit com.example.notion --json
```

---

## `nimbus extension verify-provenance <id> [--json]`

Re-checks, offline, the build provenance a registry install kept for the installed version of `<id>` (`extension.verifyProvenance`; CLI-only, not over the LAN, not in the desktop app). When the install showed provenance and the registry had published the attestation's Sigstore bundle, the install stored that bundle on the extension's row; this command verifies it again against the Sigstore trusted roots of the running Nimbus release (public-good and GitHub's instance): the certificate chain, the transparency-log or timestamp evidence, a SLSA v1 statement naming the package's sha256, and the certificate's repository, commit, workflow and runner. No network request is made and nothing is written. It prints one line, `<id>@<version>: <provenance sentence>; re-verified offline …` or `; not re-verified offline: <reason>`, and exits `0` only when it verified. A version with no recorded provenance prints `no build provenance was recorded when it was installed`, and one whose bundle was not kept prints that it cannot be re-checked; both exit `1`. `--json` prints the gateway's reply (`status`: `verified`, `unverified`, `no_bundle` or `none`, with `instance` or `reason`). `nimbus extension info <id>` shows the same provenance sentence as it stood at install time, on its `Provenance:` line. Evidence only: whatever it says, nothing is enabled, disabled or blocked. Bounds: an update records no provenance, so the record of the old version stops being shown; a later Nimbus with newer roots may verify what an older one could not, and the reverse.

## `nimbus extension remove <name> [--yes] [--force] [--clean-deps] [--json]`

Uninstall an extension and remove its process. Its sync stops first, and then everything it synced is purged under the id it synced under (its `ext_` id, or the legacy connector id it is bound to): every index item, the connector's scheduler and status rows, and every credential its approval granted — for an extension bound to a legacy connector that includes the legacy key (for example `readwise.token`), exactly as `nimbus connector remove readwise` would. Revoking (`nimbus extension revoke`) or disabling it stops sync and keeps the items.

If other installed extensions depend on this one, the remove is refused unless `--force` is passed. With `--force`, the removal proceeds after a warning listing the affected dependents; the startup completeness guard will hard-disable those dependents on the next Gateway start via `MissingDependencyRegistry` (T2 PR 4).

**Members installed only for it.** The result's `orphanedDependencies` lists the packages that came in only as dependencies (of this extension, or transitively of a starter pack it pulled in) and that no remaining extension still needs, ordered so each comes before what it depends on. A package you installed yourself is never listed, nor one another installed extension still depends on. When stdin and stdout are both terminals and there is no `--yes`, the CLI asks `Also remove <n> package(s) installed only for <id>: <ids>? [y/N]` (on stderr); `--clean-deps` removes them without asking (`--clean-deps --yes` works in a script); otherwise, or when the offer is declined, it prints `Kept <ids>, installed only for <id>; remove them with: nimbus extension remove <a> && nimbus extension remove <b>`, one command per kept package, dependents first (`<id>` is already removed, so `--clean-deps` on it would no longer work). Each listed package is removed by its own `extension.remove`, in that order, with no further prompt; one that fails is reported and the rest still go, and the command then exits 1. These lines go to stderr, so stdout stays the removal's JSON result. The desktop does not offer the removal; it shows `Also installed only for <id>: <ids>. Remove them from the CLI with nimbus extension remove <id>.`

```bash
nimbus extension remove nimbus-notion
nimbus extension remove nimbus-notion --force
nimbus extension remove nimbus-notion --yes --json
nimbus extension remove com.example.starter --yes --clean-deps
```

---

## `nimbus extension update [<id>] [--check] [--to <version>] [--accept-publisher-key <fingerprint>] [--json]`

Apply a cached auto-update bump (T2 PR 3). Without an id, lists pending updates the daemon detected on its last poll; with `--check`, forces an immediate poll first. With an `<id>`, applies the cached bump for that extension after HITL consent (`extension.autoUpdate` for a forward bump, `extension.downgrade` for a backward one). Both approvals state what the resulting version reaches on this machine (`networkReach`, `fileAccess`; the desktop shows them as `Network:` and `Files:`). A forward bump reads the installed manifest's permissions with the update's diff applied, plus anything its added dependencies declare; a downgrade reads the rollback target's own manifest from the version kept on disk, never the diff, which does not mention the version installed now. When that manifest cannot be read the approval says `not known here`.

**Updates come only from an extension's own source registry.** The daemon (constructed on every boot unless `NIMBUS_EXTENSIONS_DISABLE_AUTO_UPDATE=1`) reads the current `nimbus registry` table on each tick, groups the registry-installed extensions by the registry they came from, fetches each registry's signed `index.json` once, and fetches a `manifest.json` only for an extension whose index shows a newer version on its channel (`stable`, or `stable` plus `beta` for an extension installed with `--channel beta`). It checks an extension only while that registry's root fingerprint is still the one it was installed under; a local-path install is never auto-updated, a removed registry yields nothing, and the same id in another registry is ignored. Each list row names the source registry (`from <registry>`). A new publisher key is followed without a prompt of its own when the publisher signed a rotation to it from a key the Vault trusts, or Nimbus verifies the publisher with it; the update prompt then states the change. Each row's status is about the SIGNATURE — `signature verified`, `signature failed`, or `publisher key changed` when the key conflict stopped the check — followed by `✓ @<handle>` when Nimbus verified the publisher (the badge is computed when the list is served, never cached with the update, and never shown for an update whose signature did not verify). Before trust layer PR 3c the row printed the raw `publisherStatus` and `verificationStatus` tokens; `--json` still carries both, plus `verifiedPublisher`. The update prompt states `Verified publisher: …` or `Unverified publisher` too. When the key conflict applies, applying is refused (`reason: publisher_key_conflict`, whose hint names the new fingerprint) unless you pass `--accept-publisher-key <that fingerprint>`, which the prompt states as `publisher key CHANGED from … to …, not vouched for by any rotation or by Nimbus`.

**Updates that add dependencies.** Detection resolves the new version's dependencies through the extension's own source registry, or, for a dependency that names its registry, through that registry when you have already added it (`nimbus registry add`; the built-in official registry counts as added, except under the air gap), and a row that would add packages ends with `adds <id>, <id>`. A row whose dependencies cannot be resolved ends with one `conflict: <reason>` per conflict (a version conflict, a dependency registry you have not added, a registry or blocked-package failure, or an unreachable registry when offline); applying it is refused with one `update_conflicts: <reason>` hint line per conflict, and nothing changes. A refused dependency's own dependencies are not solved, so a conflict inside them shows once it is fixed. The `extension.autoUpdate` approval lists every package the update adds (id, version, registry, publisher, permissions), the union of permissions and a `Needs:` block for connectors not yet connected; only what the approval listed is installed, each from the registry its declaration resolves to and after that index is re-checked at apply. Applying prints `updated <id> to <version>`, then one indented `+ <dep>@<version> from registry <name> (installed as a dependency)` line per added package, then `Nothing runs until you approve it: nimbus extension approve <id> && ...` for the added packages that have code, with the updated extension last when its approval went stale (and it is not a starter pack), then `Needs:`. On a terminal the same walk as after an install offers to approve and connect them. If the swap or the database write fails, the previous version is restored and the added packages are removed again. When the new version no longer declares a dependency that was installed only as a dependency and nothing else needs it, applying also prints `Kept <ids>, no longer needed by <id>; remove them with: nimbus extension remove <id> && ...` on stderr, as a downgrade does; it is kept, never removed for you.

The daemon only detects; applying is always the owner's `extension.autoUpdate` prompt, which shows the source registry and its root fingerprint. Apply re-verifies against the registry's current signed index (manifest hash, publisher key, I16 signature) and checks the package hash before anything is swapped. An applied update changes the extension's tree digest, so its run approval no longer matches: run `nimbus extension approve <id>` again before it runs. An update whose new version is a starter pack is the exception: a pack has no code, its run approval is removed, and the prompt says `The new version is a starter pack: it has no code to run, and its approval to run is removed.` `[llm] enforce_air_gap` refuses remote registries here exactly as it does for install and search; a local-folder registry still works.

**Score comparison on an update.** A pending row from a registry carries a comparison of the installed version's signed score against the offered version's, read from the signed index the daemon had already fetched for the poll (`qualityChange` in `--json`, `{ state, text, ... }`): `quality 100 → 75 (-25)`; `quality unchanged at 100/100`; `quality 100/100 on 4 cases → 75/100 on 8 cases` when the two scores were measured on a different number of cases, which makes the difference not a like-for-like drop; or `quality not compared: <reason>` when a side is not scored, has a malformed score, or the index no longer lists the version. A forward update's `extension.autoUpdate` approval carries the same text as `qualityChange` (the desktop draws it under the badge). The approval makes its own read of the registry's index, which an offline gateway waits on for at most 5 seconds before the prompt appears, and if that read fails or runs past 5 seconds it says `quality not compared: the registry could not be read or verified just now` and the prompt proceeds. A downgrade (`extension.downgrade`) has no comparison: a rollback target's score says nothing about a decision to go back. **A drop only informs.** There is no threshold, no setting, and nothing is held back, refused or warned beyond that line; the update daemon has only ever detected updates and never applied one, so no update is held by this. Until a registry publishes scores, which no live registry does yet, every row reads `quality not compared: neither version is scored`. The comparison is of the registry's signed numbers for the publisher's own tests; it does not say the new version is worse or better to use.

```bash
nimbus extension update --check                       # force poll + list
nimbus extension update                                # list cached only
nimbus extension update com.example.notion             # apply cached toVersion
nimbus extension update com.example.notion --to 1.0.0  # roll back to a cached _prev
nimbus extension update com.example.notion --json
```

Exit code is `0` on success, `1` on apply failure (with a stderr hint — e.g. `publisher_key_conflict` names the registry whose key changed).

---

## `nimbus extension downgrade <id> --to <version> [--json]`

Roll an installed extension back to a cached previous version (T2 PR 3). The `<version>` must already exist on disk under the extension's `extension-versions/<slug>/prev/` directory — typically the version the auto-update flow saved when the user accepted the previous bump.

```bash
nimbus extension downgrade com.example.notion --to 1.0.0
nimbus extension downgrade com.example.notion --to 1.0.0 --json
```

Fires the `extension.downgrade` HITL action type so the consent prompt clearly distinguishes the direction from a forward update.

A downgrade rewrites the extension's dependency edges to match the restored version. It does not remove packages the newer version had added: those that nothing else needs are reported on stderr as `Kept <ids>, no longer needed by <id>; remove them with: nimbus extension remove <a> && nimbus extension remove <b>` (dependents first), and `--json` carries them as `orphanedDependencies`.

---

## `nimbus extension report <id>`

Opens a report about an installed extension on its SOURCE registry: the registry's report destination (its signed index's `reportUrl`; the built-in registry's is baked), asked for that registry only, so a third-party extension is never reported to Nimbus. For a GitHub issue form the title and body are pre-filled with public metadata only: extension id and version, publisher id and key fingerprint, the source registry's local name (never its URL), the Nimbus version and OS family — no paths, logs or config; you write the description in the browser. The URL is printed; on a terminal you are asked `Open it in your browser? [y/N]`, and only a yes opens it (an `https:` URL only). When the query string is opened, it reaches github.com. A local-path install, a registry that names no destination, or a registry that no longer lists the extension refuses with `ERR_REPORT_NO_DESTINATION` naming where it came from (exit 2).

```bash
nimbus extension report acme/notion-tasks
```

## `nimbus extension sponsor <id> [--registry <name>] [--index <n>]`

Shows the funding links an extension's author declared and, on a terminal, opens one in your browser after an explicit yes. `<id>` is an installed extension, or with `--registry <name>` an extension in that added registry (its newest listed version's links, headed `Funding links for <id> (from <version>, <channel>):`). The command prints every link as `<n>. <label> <url>` first. `--index <n>` (default `1`) picks which one to open.

On a terminal (stdin and stdout both) it asks `Open <host> in your browser? [y/N]` and opens the link through the system browser only for a yes; any other answer opens nothing and exits `0`. Off a terminal nothing is asked or opened: it prints `Open <url> in your browser to sponsor.` and exits `0`. Every link is checked as an `https` URL before it is printed or opened, and Nimbus takes no payment and sees none. When the installed extension is blocked or failed its signature check, a `Note:` line says Nimbus refuses to run it, so the owner can check before paying its author.

Exit code `0` for success or a declined prompt. Exit code `1` for an unknown extension or a registry error, a malformed funding field (`<id>'s funding field is malformed and is ignored.`), an extension with no links (`<id> declares no funding links.`), or a browser that would not open. Exit code `2` for a usage error, including an `--index` past the last link.

```bash
nimbus extension sponsor acme/notion-tasks
nimbus extension sponsor acme/notion-tasks --registry nimbus-official --index 2
```

The desktop app shows no funding yet; a Sponsor button there and on the registry page is tracked under **Marketplace page and desktop tile** in the [roadmap](../roadmap.md).

## Registries

A registry is a static folder (or website) of signed extension packages. Two groups of commands work with one: `registry maintain` builds it offline, and `registry add|list|refresh|remove` tell the gateway which registries to trust. Searching and installing from a registry are `nimbus extension search`, `info` and `install`.

### `nimbus registry add|list|refresh|remove`

Gateway-backed commands (the gateway must be running). All four are CLI-only: refused over LAN and on a `--demo` root.

- `add <name> <url> [--fingerprint <fp>]` fetches the registry's index, verifies it against its OWN root key, and then asks you, under the `registry.add` approval, to pin that root key. `<name>` is `[a-z0-9][a-z0-9-]*`, at most 32 characters; `<url>` is an `https://` URL, an `http://` loopback URL (outside a production runtime: the compiled release binary, or NODE_ENV=production), or an absolute local folder path. The prompt shows the name, URL, root key fingerprint, extension count and index date. `--fingerprint` is a pin check, not a way to skip the prompt: pass the 32-hex fingerprint you got from the maintainer out of band and a mismatch refuses BEFORE you are asked (the gateway trims and lowercases it). Needs an interactive terminal; there is no `--yes` and `NIMBUS_SCRIPT_CONSENT_SOURCE` cannot answer the prompt. The index fetch is recorded in the egress ledger even if you then decline. A delegated approver can never answer this prompt.
- `list [--json]` shows each registry's name, URL, fingerprint, last fetch and whether its index is stale (generated more than 30 days ago). Reads the local database only; no network.
- `refresh [<name>] [--json]` re-fetches and re-verifies one registry, or all of them. Each result is reported separately and the exit code is `1` if any failed. A root key that changed, a bad signature or an older `sequence` than the last seen is refused and never re-pins.
- The built-in official registry `nimbus-official` is not in this list and cannot be added, refreshed or removed here; see "The built-in official registry" under `nimbus extension install`.
- `remove <name>` forgets the registry. Extensions already installed from it stay installed and keep running; they get no further updates, and the command names them (so does `nimbus doctor`, until you add the registry again or remove them). Needs no approval.

```bash
nimbus registry add main https://registry.example.com/nimbus --fingerprint 3f9a0c52b1d84e67a2c05f8e91b3d4a6
nimbus registry list
nimbus registry refresh main
nimbus registry remove main
```

## The trust feed

The Nimbus trust feed is one signed `trust.json` that carries publisher-key revocations, extension takedowns and verified publishers. The gateway fetches it on a timer and stores what it carries, together with the same kinds of statement found in every verified registry index. The release follows the Nimbus feed at `https://nimbus-agent.github.io/nimbus-trust/` (root-key fingerprint `2a4f4e3d803f239da2cdd04fe41e6feb`) and carries a snapshot of it, applied at boot, so a machine that has never reached the feed starts from the feed as it stood at release time. Revocations and takedowns carried by a verified registry index are enforced as well: install, update and spawn refuse the code they cover until the owner re-approves it with `nimbus extension approve`.

### `nimbus trust status [--json]`

What the feed last told this machine: its URL, root-key fingerprint, the sequence accepted, when it was last updated and last attempted, how often it is checked, and how many revocations, takedowns, key rotations and verified publishers are stored. `nimbus doctor` warns when a configured feed was last updated more than 7 days ago, or when a fetch was attempted and none has ever succeeded; a gateway that has not tried yet (the first check runs a few seconds after start) gets an `[info]` line instead.

### `nimbus trust refresh [--json]`

Fetches the feed now. It prints `updated to sequence N`, `unchanged`, `not configured`, or `refused` with a code, and exits 1 on `refused`. A feed served at an older sequence than the one already accepted is refused with `ERR_TRUST_FEED_ROLLBACK`; different content at an accepted sequence is refused with `ERR_TRUST_FEED_EQUIVOCATION`. Under `[llm] enforce_air_gap` the fetch is refused. Every remote fetch appends one egress-ledger row of the `registry` class, under the reserved name `nimbus-trust`, which `nimbus registry add` refuses. On a demo root, `refresh` is refused.

`[extensions] trust_check_interval_hours` (default 1, range 1..24) sets how often the feed is fetched.
