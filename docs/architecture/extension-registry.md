# Extension Registry Client and Trust

Part of [Nimbus Architecture](../architecture.md).

## Extension registry client

**PR 3 of 4 shipped 2026-10-18** (Phase 9.5 project 1; migration V71; I29 `registry` class, static D22(h); HITL type
`registry.add`; I20 widened; no new invariant, the update daemon and I44 are PR 4). The registry FORMAT is described under
[Extension Marketplace](./extensions.md#extension-marketplace--tauri-ui); this section is the client.

**Registries table.** `extension_registry` (V71, `extensions/registry/registry-store.ts`) holds one row per registry the owner
added: a name, a URL or local path, the pinned root key and `last_sequence`, the highest index `sequence` ever accepted, which is
the rollback anchor. `extension` gains nullable `source_registry`, `source_root_fingerprint` and `source_channel`, written at install
and shown by `nimbus extension list|info`. The table lives in the index, not in `nimbus.toml` (see Rejected).

**Trust model.** Two roots, as in the format: the registry root key vouches for the catalogue, the publisher key vouches for the code.
The root key is pinned by the owner at `nimbus registry add` (TTY only, no `--yes`, the `registry.add` HITL prompt shows the key's
fingerprint, an optional `--fingerprint=` is checked against it); `registry.add` is owner-gated and never delegable (I20). Every fetch
is then fetch-and-verify against that pinned key: the index signature, a `sequence` no lower than `last_sequence` and, at an equal
sequence, the same document (the SHA-256 of its signing bytes, `last_index_sha256` since V76; a different document is
`ERR_REGISTRY_EQUIVOCATION`, and a row added before V76 adopts the first document it accepts), with the write that advances the floor
conditional on both, so two racing refreshes can neither move it backwards nor swap the document accepted at it, and per-file SHA-256s
from the signed index. The
publisher key is taken from the signed index, never fetched separately.

**Transports** (`registry-transport.ts`, `registry-fetch.ts`): https; loopback http outside production; and `file:` or absolute paths
(UNC, device and file-host forms refused). Redirects are followed by hand, at most 3, each hop re-checked against the same rules;
index, manifest and package have size caps, rechecked after a local read. Every REMOTE request appends one I29 `registry` row first,
each redirect hop included; a local registry appends nothing; `enforce_air_gap` refuses a remote registry.

**Multi-registry rules.** A bare extension id present in more than one registry is REFUSED, never resolved by priority; the owner names
one with `--registry`. `extension install <arg>` decides path versus id: an argument that exists as a path installs from disk (and then refuses `--registry`/`--version`/`--channel`); one that does not exist and can only be a path (a separator, drive letter, leading `.`, `~` or `/`) is an error; anything else is looked up as an id in the registries. `--channel beta` opts in to
pre-releases; `--version` pins one.

**Install verification order** (`install-from-registry.ts`, all BEFORE the prompt): verified index, then manifest and package
SHA-256 against the index, then the publisher key from the index, then the I16 manifest signature, then refusal on a Vault
publisher-key conflict, then the entry hash. Only then does the reused `extension.install` prompt run, now naming the source registry
and root fingerprint; `--yes` is refused for registry installs. The update daemon checks each registry-installed extension
against that recorded source ([§ Extension Auto-Update](./extensions.md#extension-auto-update-t2-pr-3)).

**Built-in official registry** (`extensions/registry/builtin-registry.ts`, Readwise unbundling gateway PR 5; added in V73). The
release carries one registry's URL and root key, `BUILTIN_REGISTRY`, baked in by the pilot's PR 7:
`https://nimbus-agent.github.io/nimbus-mcp-servers/` (the trailing slash is load-bearing: `index.json` is
resolved against it) with root fingerprint `6fb9beb2cf6bdc748c72c03b30b83a9a`. It is `null` only in test
compositions that pass `builtin: null` so nothing reaches the network. It is NOT a row of `extension_registry`: `registry list`/`refresh` stay the
owner's list, and adding it to that list stays a `registry.add` decision under another name. It has a reserved name,
`nimbus-official`, which `registry.add` and `insertRegistry` refuse outright (`ERR_REGISTRY_NAME_RESERVED`, every spelling that
trims and lowercases to it, no URL/key exception); its own I44 sequence floor in `builtin_registry_state`, bound to the root key it was recorded under (known limit: a fetch under a different root key REPLACES that floor, where the owner path refuses a stale key, so a gateway downgrade followed by an upgrade resets it); and one resolver,
`resolveRegistry`, which `registryTargets`, `collectRegistryUpdates` and the update-apply path use in place of `getRegistry`, with
`recordAnyRegistryFetch` recording a verified fetch in whichever store the row came from under the same anti-rollback rule. A bare
`extension install <id>` searches the owner's registries plus the built-in one, which is omitted when an owner registry already carries
its root fingerprint (the same trust root listed twice would refuse every official id as ambiguous). The config reaches these paths
only as code: the optional `builtin` field of `RegistryFetchDeps`, defaulting to the baked value, never an env var, config key or IPC
parameter. Its fetches are remote registry requests like any other and append the same I29 `registry` rows, under its reserved name.

Three behaviours follow from it being implicit. (1) *Shadowing:* an owner row named `nimbus-official` that predates the
reservation is shadowed by the built-in (its extensions then resolve to the built-in, and I44 refuses their updates on a
different root); the population is expected to be about zero. (2) *Air gap:* under `[llm] enforce_air_gap`,
`bareRegistryTargets` leaves the built-in out, since it is remote and could never be read and would make every bare id
ambiguous; a bare id only it carries answers `ERR_REGISTRY_NOT_FOUND` naming the registry that was not consulted, and naming it
with `--registry nimbus-official` is refused. (3) *Plain offline is not air gap:* an unreachable built-in still counts as a
possible carrier, so a bare install is refused as ambiguous (another registry was readable) or unreachable (none was), per
I44. `registry search` reads the owner's registries only, so it does not include the built-in.

**IPC.** `registry.add|list|refresh|remove|search|info|install|cloneSource`; the whole `registry` namespace is LAN-forbidden
(the denylist, so this is an explicit entry) and refused on a demo root. Only the reads `list`, `search` and `info` are on the Tauri allowlist.

**`registry.cloneSource` (author onboarding PR 2, `nimbus extension clone`).** The door (`handleCloneSource` in `ipc/registry-rpc/clone-source.ts`) refreshes the trust feed first (as `registry.install`), then `extensions/registry/clone-source.ts` `cloneRegistrySource` runs the install's verified chain (`fetchVerifiedPackageBytes`: root key, sequence floor, index hashes, the I16 signature against the index-named key, I48 blocks) and stages the archive at `<dataDir>/registry-clone-staging/c-*/package.tgz`, swept after one hour. It makes no publisher-key decision and stores no key (owner ruling R5), writes no `extension` row and asks no approval. Its only shared writes are the fetch's own: the registry's sequence advance and registry egress ledger rows (I29).

**Rejected alternatives.**

- *TOFU fetch of the publisher key from `/publishers/{id}.key`.* A first-use fetch trusts whatever the host answers with, and a
  compromised host can swap the key and the package together. The key travels inside the signed index instead, so it is vouched for by
  the root key the owner pinned.
- *Priority-ordered registries.* Resolving a bare id by list order lets an earlier registry silently shadow a later one, so adding a
  registry could change what an existing id installs. Ambiguity is an error; the owner chooses.
- *Registries in `nimbus.toml`.* A trust root is state the owner approved through a HITL prompt, with a rollback anchor that must
  update atomically with a fetch; a hand-edited config file has neither the approval nor the transaction.

**Eval suites and `quality` (format only).** A package may carry `evals/*.eval.json` suites (`registry-format`: `eval-suite.ts`,
`eval-score.ts`, `eval-quality.ts`). A case names one tool, a fixed input and one of three deterministic rubrics (`exact`,
`json-match`, `one-of`; a `one-of` without a `path` compares the whole reply: a string value matches the raw reply text, and any value also matches the reply parsed as JSON, so the reply `42` matches `"42"` and `42`); the score is `floor(100 * passed / cases)` in integer arithmetic, so the same package always scores the
same, and a suite that fails to parse is an error, never a partial score. `evals/` is packaged with the extension and counts
toward the file-set rule (rule 13); a starter pack may not carry it. A version entry in the registry index may carry an optional
`quality` object, signed with the rest of the index by the registry root key (the party that measured the score signs it, not the
author); `parseRegistryIndex` carries it raw and `readVersionQuality` reads it as scored, unscored or invalid. The gateway caches
no index entries, so there is no table: a score is read from the verified index when asked (below).

**The eval runtime (`extensions/eval/`, invariant I49 / static D38).** `nimbus eval --package <dir>` is gateway-free: the CLI
spawns the gateway executable's `__nimbus-eval` role (`ROLE_SENTINELS.eval`, dispatched by `index.ts` through a dynamic
import, so the role never evaluates `gateway-main.ts`), and reads the one JSON document it writes to stdout (capped at 8 MiB;
the role's stderr, which carries the extension's, is kept to its last 64 KiB; 12 min wall clock). The role loads the package
(`eval-source.ts`: install rules for the manifest, I16 against the key the manifest carries when signed) and calls
`eval-runtime.ts` `runEvalSession`, which asks `canConfine` about the eval policy first, then stages a re-digested copy of the
package file set under `<sandboxDir>/ext-stage/eval-<uuid>` and spawns it through `eval-spawn-spec.ts`
`buildExtensionEvalSpawnSpec`: the extension launch command (`extensionEntryCommand`, shared with the run builder from the
dependency-free `extension-launch-command.ts`, so the role's graph reaches no `db/`), wrapped by
`wrapServerSpecInCwd` with the stage as cwd, permissions exactly those of a zero-grant run (`network: []`, read = the runtime's
paths, `write: []`), env `extensionProcessEnv({})`, sandbox id `eval.<serviceId>` (never the run profile's `ext.<serviceId>`).
`@mastra/mcp` is imported only inside the run, after console output is routed to stderr, and driven with
`onToolError: "return"`; a reply's text items are joined and judged by `registry-format`'s rubrics (`eval-reply.ts`), a reply
carrying `structuredContent` has its `content` recovered and is judged a non-error (a stated bound). Cases run one at a time in
suite order, 30 s each clipped to the run's 10 min; a timeout fails that case and respawns from a fresh stage. A dropped
transport is a stated v1 bound: `@mastra/mcp` reconnects once in place and retries the call on a new child from the same spec
and stage (the sandbox grants no write, so the retry sees the same package and input); a drop that repeats is scored `crash`
and respawns from a fresh stage, one that does not is scored on the retry's reply. Stages are removed in a last pass after
every child is disconnected, and a run first sweeps eval stages older than an hour (best effort: an entry it cannot read is
skipped). Nothing leaves the machine and no Vault, DB or IPC is opened, so there is no egress row, no index write and no executor. A package
that declares `contractVersions` is evaluated behind the same `__nimbus-handshake` role as a run, labelled `eval.<serviceId>`,
with no reason file (an eval has no slot to read one back): the declaration travels from `loadEvalPackage`'s verified parse
through the stage (`EvalPackageSource` / `EvalStagedPackage`), and a refusal fails the listing, so the run rejects
`ERR_EVAL_START_FAILED` (a `--baseline` check records `no-listing` instead and retries once). `handshake-spec.ts` is dependency-free, so the eval graph still reaches no `db/`, `vault/`, `ipc/` or
`egress/` module (I49).
**Evaluating an INSTALLED extension (`extension.eval`, I49's second half).** `nimbus eval --extension <id>` goes through
the gateway: the CLI sends one id, `extension.eval { ids: [id] }` (the IPC method accepts 1 to 50), on a terminal-only consent client (`--yes`/`-y` and a
non-TTY stdin/stdout are refused before connecting) and exits 0 when the eval ran, 2 otherwise. The handler
(`ipc/automation-rpc/extension-install.ts`, owner-gated through the per-call gate-only `buildExtensionGateExecutor`, so consent goes to the
calling client; with `[extensions] runtime = false` it refuses first, `ERR_EXTENSION_EVAL_RUNTIME_DISABLED`, `-32603`, with no
prompt) hands the ids to `extensions/installed-eval.ts` `evaluateInstalledExtensions`, which works in three phases.
(1) Pre-consent, no extension code runs: each id is verified by `verified-extension.ts` `readVerifiedExtensionForEval` (the
I43 checks without a run grant: strict hashes, tree digest, I16, entry containment, and any open I48 block refuses it; it
needs no grant, grants none and records no acknowledgement) and its suites are read and counted; a failure becomes that id's
result. (2) ONE `extension.eval` approval for the whole call, listing `{ id, version, cases }` per extension and the fixed
fact that they run with no network and no credentials; `extension.eval` is in the I2 frozen set and never delegable (I20). A
denial is `ERR_EXTENSION_EVAL_NOT_APPROVED` (`-32603`) and nothing runs or is staged. (3) Post-consent, one at a time: reload,
re-verify and compare with the pre-consent verification (version, install path, tree and files digests; any difference is
`ERR_EXTENSION_EVAL_CHANGED`), then the same `runEvalSession` as `--package`,
staged under the gateway's `<sandboxDir>`. The result is one entry per requested id, in request order:
`{ id, version, ok: true, report }` or `{ id, version, ok: false, error: { code, message } }`. `extension.eval` is
LAN-forbidden, refused on a demo-rooted gateway, not on the Tauri allowlist, and `gateway_internal` for MCP proposals. An
approved call runs to completion (each run bounded by its 10 min deadline) even if the calling client disconnects; the
result is then discarded.

**Evaluating every installed extension (`nimbus eval --installed`, CLI only).** `packages/cli/src/commands/eval-installed.ts` runs
four phases over IPC, on the same terminal-only consent client as `--extension`. (1) `extension.list` yields the candidates:
enabled rows that are not starter packs, at most 50 (`ERR_EVAL_TOO_MANY_EXTENSIONS`). (2) ONE `extension.eval` for all of them, so
one approval; a denial is `ERR_EXTENSION_EVAL_NOT_APPROVED`, and the answer must hold exactly one entry per requested id, in
order, or the run fails `ERR_EVAL_BAD_RESPONSE`. (3) Only after the eval, one `registry.info` per evaluated extension that has a
source registry (never for a row without suites or with an eval error), sequentially: the signed score of exactly the evaluated
version, else a reason (local install, version not in the registry, not evaluated, invalid score, registry unreadable).
`registry.info` checks the NEWEST version's manifest, so a missing or bad newest manifest makes an older evaluated version's score
`registry unreadable`; this never affects the exit code. (4) Render. A regression is registry minus local above `--threshold`
(default 5). Exit codes: 2 on a whole-run failure or any eval error, else 1 on a regression, else 0. The gateway gained nothing
for this. The CLI's IPC budget is 6 hours, so 50 extensions at the per-run limit could outlast it and fail `ERR_EVAL_IPC`. The
comparison needs a registry that publishes scores.

**Registry scoring (the registry action's `score` mode, spec ruling R8).** Extension code never runs in the job that holds
the registry root key. The sign workflow `nimbus registry maintain init --github` writes has a `score` job before `sign`
(`contents: read`, no environment, no secrets, no persisted credentials) that installs bubblewrap, probes it as the runner
user, downloads the pinned release's `nimbus-gateway-linux-x64` and checks it against that one line of the release's
`SHA256SUMS`. The action (`packages/github-actions/registry-action/src/score.ts`) validates every unsigned version exactly as
`sign` will and, for each whose package holds a suite, unpacks it into a directory of its own and spawns
`<gateway> __nimbus-eval --package <dir> --json` by absolute path with a minimal environment (`PATH`, a private `HOME`),
reading the one document under the role's 12-minute deadline and an 8 MiB stdout cap. On POSIX the role leads its own
process group and every kill (the deadline, a stdout overflow) is a `SIGKILL` of the whole group, so the sandbox wrapper that
inherits the role's stderr dies with it, and each kill bounds the run whether or not an exit follows; after the role exits,
whatever is left in its group is killed too. The whole run has a 14-minute budget inside the job's 20 minutes; once under a
minute is left, every further version with suites gets an `ERR_EVAL_BUDGET` entry without running, so hanging suites cannot
turn the job red; a timeout whose deadline the remaining budget set says so, so a legitimate suite is not blamed. No state is
kept across runs, so that relief is per run only: a version whose eval failed stays unsigned and is scored again on every sign
run (a push to the default branch or a `workflow_dispatch`) until it scores or its directory is removed, and a hanging suite
spends 12 of the 14 minutes on every one of those runs; the score summary lists such versions with that remedy. It writes `scores.json` (`{ "<id>@<version>": { packageSha256, quality } | { packageSha256, error } }`),
always and atomically, and uploads it as an artifact. `sign` (`needs: score`) downloads the artifact into the runner's temp
directory, never the checkout (the score job controls its contents, and extracted into the workspace it could write into the
`.git/` of the job holding the root key), and reads that file once as untrusted input (at most
4 MiB, into a `Map`, so a key such as `__proto__` is only ever a key): a version with suites is signed only with an entry under its own `<id>@<version>`, for its
own `packageSha256`, whose quality `parseEvalQuality` accepts, and that quality (exactly `scorer`, `score`, `cases`,
`passed`, `rubrics`; never the per-case `results`) becomes the entry's signed `quality`; a version without one is skipped
with a warning and scored again by the next sign run, and a version without `evals/` is signed with no `quality`. Because `sign` needs
`score`, an infrastructure failure of the score job skips the whole sign run, trust requests included, until the workflow is
re-run. The score and check jobs fetch without credentials, so the registry repository must be public: in a private one the
score job fails and every sign run is skipped. The official `nimbus-mcp-servers` registry's index carries scores. The check job scores a pull request's version the same way when given `nimbus-gateway`; it then takes no
`github-token` (the action refuses both together) and leaves provenance to `sign`. The compiled release binary runs the
role: the published `v10.10.0` `nimbus-gateway-linux-x64` scores the e2e fixture package 71 (7 cases, 5 passed) under
bubblewrap as a non-root user, the same numbers as the source e2e. The job log shows `sandbox: degraded mode (no per-host
network gating)` for a release that carries no helper, which is harmless: evals run with no network, so the helper's job (per-host networking) never applies. Releases that ship the helper do not print it.

**The baseline (`__nimbus-eval --baseline`, I49, project 6 PR 3).** A sibling of `runEvalSession` in `eval-runtime.ts`, `runEvalBaselineSession`, starts the package's server, up to twice, under the same eval spec (`buildExtensionEvalSpawnSpec`: no network, no write, baseline env, sandbox id `eval.<serviceId>`) and lists its tool definitions through `@mastra/mcp`'s `listToolDefinitionsWithErrors`, which carries each server's raw `inputSchema` (`listToolsWithErrors` returns tools Mastra has already converted without validating). `registry-format`'s `judgeToolDefinitions` checks each one structurally (a name of 1 to 128 characters with no whitespace or control character; an `inputSchema` object with `type: "object"`, `properties` absent or an object of objects or booleans, `required` absent or an array of strings) and nothing compiles a schema. A failed listing or a timeout is tried once more from a fresh stage; a fault in the client itself throws `ERR_EVAL_START_FAILED` at once and records nothing. So the result is `{ scorer: 1, passed, tools, failure? }` with `failure` one of `no-listing`, `listing-timeout`, `invalid-tool`, never text from the child. It is a separate role run, so a suite error cannot lose it and a package with no suite still gets one; a starter pack never runs. The registry action's `score` mode runs it before the suites with its own 3-minute deadline, `score-package` runs it for one `.tgz` a registry publishes with `maintain add` (packed once by `nimbus extension pack`, because Node and Bun gzip a directory differently), and `registry-format`'s `scores-file.ts` is the one judge both `sign` and `maintain add --scores` use: a baseline is optional, carried raw, never part of `quality` (`parseEvalQuality` takes exact keys) and never a reason to skip or refuse; a malformed or unbound one is ignored with a notice. The gateway reads it through `readVersionBaseline` into `version-evidence.ts`'s `baseline` evidence, shown as the `Baseline:` line before `Tested:` in `extension info --remote`, the `extension.install` approval and the desktop; the line names the registry that checked and no code reads the baseline to decide anything. Stated limits: Mastra drops a tool with an empty name before the check sees it. A tool with no `inputSchema` makes the whole listing fail, and so does the client's own parsing of a non-array `required` or a `type` other than `"object"`, so each of those reads as `no-listing`. A duplicate name is invisible: the client keeps only the last tool of that name, so the check sees only the tools the listing kept. A run where no child could start would record `no-listing` on a good version, so the score job's summary says what each version got, with or without an entry, and says to check the sandbox setup when a baseline reads `no-listing`.

**PDF clips (`POST /v1/clips/pdf`, invariant I65, 2026-12-15).** The browser extension cannot read a PDF its browser shows, so it sends the URL and the gateway downloads the file. `clips/pdf/pdf-fetch.ts` is the one guarded loop: at most 5 redirects, 60 s, a 10 MiB cap and a `%PDF-` check, per-hop address checks from the shared classifier (`util/ip-address.ts`'s `classifyAddress`), non-public space only for a host in `[clips] pdf_hosts` and only when the original URL was listed, no credentials and no proxy. The `clip_fetch` egress class (the seventeenth `source_type`, `per-call`; appender `egress/clip-fetch-egress.ts`, static D22) records one row per hop BEFORE that hop, so a failed append means no request. Text extraction runs in the `__nimbus-pdf-extract` role (`ROLE_SENTINELS.pdf`, dispatched by `index.ts` through a dynamic import, the only production importer of `unpdf`), started once per PDF by `clips/pdf/pdf-extract-runner.ts` under a sandbox policy with no network and no writes, a credential-free environment, a 20 s clock and a 512 KiB output cap (`platform/sandbox/bounded-collect.ts`, shared with the Infracost runner), one PDF at a time across the gateway. The service is built once at boot (`platform/assemble/clip-pdf-boot.ts`); `ipc/http-server/write-seams.ts` passes the payload through `validateClipInput` (I32) before `ingestClip`, with the page count and `truncated` as ingest's internal `pdf` argument only. Adding a coverage class means a `nimbus prove` window spanning the upgrade reads `indeterminate`, as it did for `iac_cost`. Reference: [`SECURITY-INVARIANTS.md` § I65](../SECURITY-INVARIANTS.md), [`cli/clip.md`](../cli/clip.md).

**Display.** `registry.search` gives each result the offered version's (newest stable, else newest beta, else the newest version) `quality` (`{ score, cases, passed }` or `null`);
`registry.info` gives each version `quality` and, for a value `readVersionQuality` finds malformed, `quality: null` plus
`qualityInvalid` (the reason, capped at 200 characters, since it can quote key names whoever signed the index chose). A
malformed score never fails a call. The CLI re-checks the score it is given and prints a `Quality` column in
`nimbus extension search` (`N/100` or `—`) and, per version in `info --registry`, `quality N/100 (measured by <registry>)` or
`not evaluated`. The desktop Marketplace tile shows it too ([§ Trust layer](#trust-layer)).

Shipped: the format, `--package`, `--extension`, registry scoring and the CLI display, and `--installed` (PR 5).

## Trust layer

**PRs 2a–4c of 5 (marketplace trust layer, Phase 9.5 project 3; schema migrations V76 (PR 1) and V77 (PR 3b); invariant I48 with static D37).**
The gateway accepts and stores trust statements (publisher-key revocations, extension takedowns, key rotations and Nimbus
publisher verifications, PR 2a), refuses revoked or taken-down code at install, update and spawn (PR 2b), and follows a
publisher's key rotations (PR 3a); a registry admits publishers' own rotations and revocations into its signed index (PR 3b).

**Store** (`extensions/trust/trust-store.ts`, the only code naming `trust_statement`, `trust_statement_source` and `trust_feed_state`, D37). A statement
is stored once, keyed by the SHA-256 of its signed bytes (the first source is kept). Authority comes from
`verifyTrustStatement` against the root of the document that CARRIED it: the Nimbus trust root for the feed and its baked
snapshot (`nimbus`), the registry's pinned root for a registry index (`registry`, stored with that registry's name and root
fingerprint as its scope — the V76 CHECK enforces exactly that), or the key the statement concerns (`publisher`). A
`publisher.verified` never enters as a block: verification is the feed's CURRENT state, replaced by each accepted feed,
while every block is a monotonic union no later document removes. A publisher-signed statement from a registry is stored only
when that registry's index lists the publisher with the key it concerns (for a rotation, either end) or an installed extension
was verified with it — "listed" meaning an entry's key closed in both directions over the index's own publisher-signed
rotations (PR 3b), so a revocation of a publisher's OLD key still lands after the registry moved the entry to the rotated key, and at most 1,000 such rows per registry; the registry's own root-signed blocks are never capped, so
filling the cap cannot suppress a later revocation. Every source a statement arrives from is recorded (`trust_statement_source`,
V77, PR 3b): a publisher-signed statement counts only for code installed from a registry whose index carried it, or everywhere
once the feed or snapshot carried it; a second registry carrying a known statement widens it and is reported like a new
statement.

**Sources.** (1) Every PINNED, verified registry index (`fetchVerifiedIndex` ingests its `statements` after the floor write;
`registry add`'s unpinned fetch stores nothing; a store failure never fails the fetch). (2) The trust feed
(`extensions/trust/trust-feed.ts`): `trust.json` fetched through `fetchRegistryBytes` under the reserved name `nimbus-trust`
(`registry add` refuses it), so air gap refuses and each remote request appends one I29 `registry`-class row (method
`trust.feed`); verified against the pinned trust root, with the registries' floor rules (lower sequence
`ERR_TRUST_FEED_ROLLBACK`, different content at an accepted one `ERR_TRUST_FEED_EQUIVOCATION`). (3) A snapshot of the feed
baked into the release, applied at boot with no network; it anchors the floor, and one older than the stored floor is
`unchanged`, never refused. **Both are baked (PR 5):** `BUILTIN_TRUST_FEED` follows `https://nimbus-agent.github.io/nimbus-trust/`
(repository `nimbus-agent/nimbus-trust`, signed in its protected `trust-signing` environment; root fingerprint
`2a4f4e3d803f239da2cdd04fe41e6feb`, separate from the official registry's root), and `BUILTIN_TRUST_SNAPSHOT` is that feed's
`trust.json` exactly as served when `bun run trust:refresh-snapshot` last ran, carried in the generated
`extensions/trust/trust-snapshot.ts`. `bun run audit:trust-snapshot` (preflight and PR CI, offline) verifies the snapshot
against the baked root key with every statement readable, and that the module is the script's output; `--live` (daily, in
`release-channel-drift.yml`) files an issue when the live feed is ahead of the snapshot, behind it, or different at the
same sequence. Before a release whose feed moved: run the refresh script and merge the regenerated module. Neither value
is read from the environment, config or IPC; tests inject theirs through `AssembleCompositionOptions.trust`, and the E2E
runner boots with none, so no E2E gateway fetches the real feed.

**Timer and boot.** Before the extension spawn gate opens, the boot pass records each installed extension's verifying-key
fingerprint (`extension.publisher_key_fingerprint`, backfilled from the Vault for rows installed before V76; an install
writes it directly) and applies the snapshot. After the gate opens, `TrustFeedDaemon` fetches a few seconds after start and
then every `[extensions] trust_check_interval_hours` (default 1, range 1–24); overlapping refreshes share one request. A
demo-rooted gateway (I41) gets no feed handle.

**IPC.** `trust.status` (feed URL, root fingerprint, accepted sequence, last fetched/attempted, age in days, interval, stored
counts) and `trust.refresh`, CLI-only (`nimbus trust status|refresh`): the `trust` namespace is LAN-forbidden, `trust.refresh`
is refused on a demo root, and neither is on the Tauri allowlist. `nimbus doctor` warns when a configured feed is more than 7
days old or a fetch was attempted and none has ever succeeded; before the first attempt (a gateway that just started) it
prints an `[info]` line instead.

**Blocks (I48, PR 2b).** `extensions/trust/trust-blocks.ts` turns stored statements into the blocks applying to one subject:
extension id, version, publisher id, the fingerprint of the key that verified (or would verify) the code, and its source
registry with that registry's root fingerprint. A `key.revoke` matches publisher id + key; an `extension.takedown` matches
extension id + publisher id + version (or `"*"`). Statements signed by Nimbus apply everywhere; one signed by a registry root
applies only to code sourced from that registry under that root; one signed by the revoked key itself (and every `key.rotate`,
for R4 taint and continuity alike) counts only for code installed from a registry that carried it, or everywhere once the feed
did (owner ruling 2026-10-27, PR 3b — a hostile registry could otherwise plant `rotate S -> victim key` plus `revoke S`). Unsigned code is never matched,
and a stored row that no longer parses still blocks. The doors, each refusing `ERR_EXTENSION_KEY_REVOKED` (reported first)
or `ERR_EXTENSION_TAKEN_DOWN`:

- registry install, before any manifest or package request, where an implicit pick takes the newest unblocked version;
- local install, before the prompt;
- the update detector, which never offers a blocked version;
- update apply, re-checked before the swap, with failure phase `trust_blocked`;
- the pre-spawn verifier: step 4a, before the tree is hashed, then step 6a for the key the Vault holds now, before the
  signature check.

**The override.** `nimbus extension approve` shows each block in the `extension.run` prompt and stores the statement ids it
showed in `extension_run_grant.trust_ack_json`. A block whose id is not there refuses the spawn, so a later takedown blocks
again. The no-change short-circuit compares the acknowledgement too. A block that lands while the prompt is open refuses
`ERR_EXTENSION_RUN_CHANGED`, and a prompt-less migration of a blocked extension is refused. `extension list|info` report
`runState: "blocked"` with `blockedBy` (the unacknowledged blocks), `registry.search` marks `blocked`, `registry.info` marks
each version `blocked` (the same `blocksFor` check, per version), and `nimbus doctor` names each blocked extension.

**Desktop marketplace tile (S4, 2026-11-18).** The Marketplace page browses registries through three renderer-callable reads
(I7, 137 -> 140): `registry.list`, `registry.search` and `registry.info`. `registry.search` takes an optional
`includeBuiltin: true` (the desktop always sends it): it then searches exactly the targets a bare `install <id>` resolves
(`registry-resolve.ts` `bareTargets`: the owner's registries plus the built-in official one unless air gap skips it, and the
reply carries `builtinSkippedForAirGap`); without it the owner's added registries only, as `nimbus extension search` has
always worked. The tile (`packages/ui/src/components/registry/`) shows the score, the `Baseline`, `Tested`, `History` and
`Checked` lines verbatim, the declared permissions and the predicted reach and file access, provenance, license, the verified
publisher, blocked versions and the funding links, and offers `nimbus extension install <id> --registry <name>` and
`nimbus extension sponsor <id> --registry <name>` to copy, built only from values the CLI accepts. It installs, adds and
opens nothing; `search` and `info` run on submit and select only, never on a timer. Not built: install or registry add from
the desktop, and opening a funding link in the browser (both copy-only; see `docs/roadmap.md`).

**Rotation (PR 3a).** The Vault keeps one key per (publisher, fingerprint) beside the legacy one-per-publisher key, and every
reader verifies with the key the extension row recorded. `extensions/trust/trust-keys.ts` answers whether a publisher may move
from the keys the Vault trusts to a new one: a revoked key never (R4 taint included); the current Nimbus verification listing it,
or ONE rotation chain from a trusted key that passes no revoked key (R3, R8), yes. `publisher-key-decision.ts` puts that
behind every door that used to refuse any different key, adds the owner's `--accept-publisher-key <fingerprint>`, and states
the change in the existing install/update prompt. `blocksFor` adds R4: a key reached from a revoked key is blocked unless
Nimbus vouches for it.

**Publisher statements in a registry (PR 3b).** A publisher signs `key.rotate` (with the old key) or `key.revoke` (with the
key it revokes) using `nimbus extension key rotate|revoke`, and passes the file to `nimbus extension publish --statement`
(or `registry maintain add --statement` for a local-folder registry). The publish pull request then also adds
`statements/<statement id>.json`. One function in `@nimbus-dev/registry-format`, `admitPublisherStatements`
(`publisher-statements.ts`), decides what a registry admits, and every writer and pre-check calls it: CLI `publish` and
`maintain add` (which refuse when anything is not admitted), and the registry action's `check` (which fails) and `sign` (which
skips with a warning, as it does for a bad version directory). Admission does not depend on the order statements arrive in. A
statement must be publisher-signed (no root key is passed, so a root-signed one confers nothing here and is carried verbatim),
for a publisher with an extension in the index, and signed by a key the index binds to that publisher, directly or through
admitted rotations. Admission runs to a joint fixed point: each round first admits revocations of keys the bound keys reach
over admitted rotations, then rotations from reached keys that are not revoked (R3, and R4 taint). So a rotation away from a key
revoked in the same batch is refused, and a refused rotation never lets its target's revocation in. Two rotations from one key
to different keys are a fork: both are refused inside one batch, and against an admitted rotation the newcomer is refused. A
rotation back to an already reached key (a loop or a repeat) is refused. Caps: 20 rotations and 50 statements per publisher,
1,000 statements per index. `check` admits the base branch's not-yet-signed statement files before the pull request's own, as
`sign` will see them. A statement once in the signed index is
never removed: deleting its file changes nothing. The pure rotation-graph walk (`rotation-graph.ts`) lives in
`registry-format` too, so the validator and the gateway (`trust-keys.ts`, `trust-blocks.ts`) follow chains with the same code.

`validatePublish`'s one-key-per-publisher rule became "the publisher's CURRENT key": the one key that every key the index
binds to the publisher leads to through admitted rotations, not revoked there (R4 included). A key that rotated away stays superseded even if its successor is later revoked: the publisher is then locked
until the registry maintainer or Nimbus acts. A new publisher may use any key the index does not revoke. Refusals name the case: `superseded` (sign with the current key), `fork`, `unrelated` (include the
`key.rotate` with `--statement`), and a revoked key is `ERR_REGISTRY_PUBLISHER_KEY_REVOKED`. When a version signed by the new key
is added, the extension's index entry moves to that key (`publisherAfterPublish`). So that a default install keeps working,
the first version under a new key of an existing extension must be on the stable channel. Stated bounds: (1) versions signed by an
earlier key stay listed but can no longer be installed from that registry by explicit version, because the gateway requires the
manifest key to equal the entry key (installed copies keep running, and `extension downgrade` restores from the local version
store); (2) a sibling extension still bound to the old key shows as a key conflict to a client that trusts only the new key,
because R5 follows rotations forward only, so `publish` names those siblings and tells the publisher to republish them.

**The verified-publisher badge (PR 3c, spec R6).** `extensions/trust/verified-publisher.ts` `verifiedPublisherFor` answers
one question from the store: does the CURRENT Nimbus verification (`readCurrentVerification`; two entries, or one that no
longer parses, count as none) list the key that verified — or, for a registry entry, would verify — the code, and is that
key unrevoked here (`isKeyRevoked`, scoped exactly as I48's blocks)? Every surface asks it with the subject it already
builds for `blocksFor`: `registry.search` / `registry.info` (the index key, that registry), `extension.list` /
`extension.info` (the row's recorded key and source; none unless the copy still matches its installed manifest and entry hashes,
and none for a copy this boot's signature check disabled), the install prompt (only after
the SOURCE manifest's signature verifies with the key it declares — the copy's I16 check runs after approval, and a
forged manifest claiming a verified key must not show a badge), and the update listing and prompt (computed when served,
never stored on the cached update, and none unless the update's signature verified). Responses and prompts carry
`verifiedPublisher` (`{ github, verifiedAt }` or `null`), prompts also `publisherBadge`, a sentence. Nothing is refused on
it. The old `publisherStatus` field (it means "the signature verified") is kept for clients but no longer rendered as
"publisher: verified" anywhere: the CLI and the desktop label the signature from `verificationStatus`, and an extension
with no publisher is "(unsigned)". A badge shows only for a publisher the trust feed verifies.

**Registry maintainers and reports (PR 4a).** `registry-format`'s `registry-requests.ts` defines a maintainer request — a
`key.revoke` or `extension.takedown`'s subject and reason, unsigned — and `signRegistryRequest`, which signs it with the
registry ROOT (a takedown takes the publisher the index binds to the id, or an explicit one for an id the index no longer
carries). A block is signed into an index once by meaning (`alreadyCarried`: same kind and subject, against statements that
verify under the index's own root), so a re-run or a renamed request adds nothing. A local-folder registry signs at once
(`registry maintain revoke-key|takedown`); a GitHub registry commits `trust-requests/<name>.json` and its sign job — the
only holder of the root key — signs it on merge, behind the `registry-signing` approval, after the extension loop so a
takedown may target an id the same merge adds. Merging and approving are the authority; the check banners a request PR
`MAINTAINER REQUEST`. The gateway already scopes registry-signed blocks to that registry's extensions under its root
(I48). The sign job also sets the index's `reportUrl` to the repository's issue form when it has none, and
`registry.info` returns the resolved registry's report URL (the built-in registry's is baked; with `reportOnly` it reads
only the signed index, so an extension whose manifest fails its hash can still be reported), which `nimbus extension
report` uses for the extension's own source registry only — pre-filling public metadata, opening an `https:` URL only
after a yes on a terminal. Per the owner's 2026-10-27 amendment to R6, a local-path install never carries the
verified-publisher badge: its manifest signature does not bind its entry file.

**Maintaining the trust feed (PR 4b).** A feed repository's default branch holds the feed's SOURCE, never a signed
document: `publishers/<publisherId>.json` (the current verification state, R7 — removing the file un-verifies),
`requests/<name>.json` (Nimbus-root blocks, unsigned) and `statements/<id>.json` (publisher-signed). One pure builder,
`registry-format`'s `trust-feed-build.ts`, turns (previous signed feed, source) into the next feed: `planTrustFeed` (no key)
and `buildTrustFeed`. `nimbus trust maintain sign` (a local folder) and the registry action's `trust-sign` mode (behind
the `trust-signing` environment, the only holder of the trust root key) both run it, and `trust-check` summarises its
plan on a pull request. Its rules: every RAW entry of the previous feed that is not `publisher.verified` is carried
verbatim — kinds this version does not know and entries it cannot parse included — so no source deletion and no
older tool's re-sign removes a block (R1); a request is signed once by meaning (`alreadyCarried` with role `nimbus`);
an unchanged publisher file keeps its signed statement byte for byte; and publisher statements go through
`admitPublisherStatements` with the publisher's Nimbus-verified keys as its bound keys, since a feed-carried
statement applies everywhere (R2) — a stranger's key cannot plant `rotate S→victim` + `revoke S`. Un-verifying
removes the entry rather than signing one with no keys, which every shipped client would drop as malformed. Stated
bound: whoever can merge into the feed's default branch and approve the signing run decides what every install
trusts; `verify-publisher` records the owner's GitHub identity check, it does not perform one. The snapshot refresh
and its audit are described under **Sources** above.

**Provenance (PR 4c).** Optional and never blocking (spec G8). A publisher declares `repository` (`owner/repo`) in the
signed manifest and attests the `package.tgz` they publish with `actions/attest-build-provenance`. When the registry's
sign job adds that version, it runs `gh attestation verify <the package bytes it hashes> --repo <repository>` (argv only,
60 s deadline, one retry for a non-definitive failure, `GH_TOKEN` from the `github-token` input in gh's environment
only) and, through `registry-format`'s `provenanceFromGhVerify`, records a `provenance` object in the version entry:
the first SLSA v1 attestation whose certificate's `sourceRepositoryURI` path is exactly `/<owner>/<repo>` (segments
compared, so `owner/repo-x` never matches), with its commit, the top-level workflow from `buildConfigURI` (a reusable
workflow signs from elsewhere, so `buildSignerURI` is not used) and the runner kind. Recorded once, with the version:
any failure is a warning and the version is signed without it. Verification is the registry CI's, never the gateway's
(no online Sigstore in the gateway); the registry root's signature over the index vouches for it like every other
field. Clients read it with the never-throwing `readVersionProvenance` and show it — `registry.info` for the newest
version (the one whose manifest it fetches), the registry install prompt as `provenanceNote` — only when the
hash-checked, publisher-signed manifest names the same repository (`provenanceMatching`). A malformed `repository` is
absent, never a manifest error. Stated bound: a version signed while that service
was unreachable carries none for good.

**Offline re-verification (S4, owner rulings OR-PROV-1 to OR-PROV-5, 2026-11-18).** `gh`'s verify output carries
each attestation's full Sigstore bundle, so the sign job also publishes the qualifying one, canonical JSON capped at
64 KiB, as `extensions/<id>/<version>/provenance.json` on `gh-pages` and pins it in the entry's `provenance` object
(`bundle`, `bundleSha256`; read with `readProvenanceBundleRef(entry, id, version)`). At the registry install door only,
`provenance-recheck.ts` fetches it (`registry.provenance`, ledgered), checks the hash, and
`provenance-verify.ts` re-verifies it with `@sigstore/verify` against the roots in `sigstore-trusted-roots.ts` (the
JSONL of `gh attestation trusted-root`, regenerated by `bun run trust:refresh-sigstore-roots`, audited offline by
`audit:sigstore-roots` and compared live daily by `release-channel-drift.yml`): public-good needs an SCT, a Rekor
entry and a signed time; GitHub's instance needs a timestamp-authority time. The DSSE statement must be SLSA v1 and
name the package's sha256; the identity comes from the leaf's Fulcio extensions (issuer, source repository, commit,
build config, runner) through `provenanceFromGhVerify`'s rule and must equal the index's fields. The outcome is one
clause of the approval's provenance sentence and a `provenanceRecheck` field, never a refusal (I51 bound 6).

**Installed copies carry it (slice 2, V105).** `installVerifiedRegistryPackage` records what the install
showed on the `extension` row (`extensions/registry/installed-provenance.ts`, the only module that names
`extension.provenance_json` / `provenance_bundle`): the five fields, the signed `packageSha256`, the
re-check result and its time, and the bundle itself when it was fetched and matched the index. The
record names its version and is read only for that installed version, so an update's new code is
never described by it. `extension.info` carries it as `installedProvenance` (`nimbus extension info`
prints a `Provenance:` line), and `extension.verifyProvenance` (CLI-only, LAN-forbidden, not on the
renderer allowlist) re-runs `verifyProvenanceBundle` over the stored bundle with no network and no
write: `nimbus extension verify-provenance <id>`, exit 0 only when it verified.

**When a block lands.** Every recording path (a verified registry index, the feed, the boot snapshot) hands the ids it newly
stored to `RegistryFetchDeps.onTrustRecorded`. `extensions/trust/trust-block-enforcer.ts` then stops the running client of
each extension they newly block and raises one OS notification per extension.

**Fresh before acting.** `registry.install` and update apply first refresh the feed best-effort (`trust-freshen.ts`: skipped
when the last fetch is under 5 minutes old, capped at 10 s). When that fails, the install prompt carries `trustFeedNote`
saying how old the feed is, and both proceed on stored state.
