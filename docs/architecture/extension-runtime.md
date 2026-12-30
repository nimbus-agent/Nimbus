# Running Extensions

Part of [Nimbus Architecture](../architecture.md).

## Extension run grants

Extension runtime PR 2 of 4 (2026-10-16; design: the extension-runtime spec § 4.4 as amended by § 11).
Install and run are two separate approvals. The install approval (`extension.install`, PR 1) lets a
package sit on disk with a recorded tree digest. The run approval (`extension.run`, an I2 frozen-set
member) records what the owner allows it to RUN with, and is asked through `extensions/approve-run.ts`.

`approveRun` checks everything it can before it asks: the extension exists and is enabled, its manifest
and entry file still match their install-time hashes and the startup signature pass has not disabled
it, a tree digest is recorded and the files on disk still produce it, every declared read/write path is
absolute, exists and resolves (after symlinks) outside the protected Nimbus locations, no declared
write path covers the extension's own install path, and a valid, unclaimed `ext_<slug>` service id can
be derived from the manifest id. Only then does it show the owner the resolved grants and ask. After the
answer it re-reads the row, re-hashes the files, re-resolves the grants and (for a first grant)
re-checks the service id against the grants stored meanwhile, and refuses
(`ERR_EXTENSION_RUN_CHANGED`) if any of that moved while the prompt was open, so the bytes and grants
the owner saw are the ones stored. The stored row (`extension_run_grant`, V70) binds `version`,
`tree_digest` and the resolved `permissions_json` to the extension; the service id is computed once and
kept across re-approvals. `extensions/run-state.ts` derives `disabled | no_grant | grant_stale | ready`
for `extension list` / `info`.

`extensions/run-grant-store.ts` is the only code that names the table, and `deleteExtensionById` deletes
the grant explicitly rather than relying on the `ON DELETE CASCADE` (it fires only on a connection with
foreign keys enabled). Static rule **D33(b)** confines the `extension_run_grant` identifier to that store
and its DDL file (`index/extension-run-grant-v70-sql.ts`); its bound is the one D32(a) states, that a
dynamically composed identifier evades a text scan and capability confinement is the real defense.
**D33(c)** confines who may create or delete a grant: `upsertRunGrant` is named only by the store and
`extensions/approve-run.ts`, `deleteRunGrant` additionally by `automation/extension-store.ts` (an aliased
import is caught; comments and test files are not scanned), with the same stated bound that a dynamically
composed call evades a text scan. The
IPC methods `extension.approveRun` / `extension.revokeRun` are CLI-only, LAN-forbidden, refused in a demo
root and absent from the Tauri allowlist. `model_access` is set by `nimbus extension approve <id> --model` (PR 4); every approval states the whole grant, so approving without the flag clears it. Since quality layer PR 7 (I52) the stored network may be narrower than the re-resolved one (`--network`); the post-prompt re-check and every spawn accept a stored grant only when its files equal the re-resolved ones and its network is a subsequence of the re-resolved network (`checkStoredAgainstResolved`; see § Extension Manifest → Narrower network grants).

`extension.credentialSet` (`{ id, name, value }` → `{ name, set: true }`) and
`extension.credentialStatus` (`{ id }` → `{ credentials: [{ name, set }] }`), behind `nimbus extension
credential set|status` (`extensions/extension-credential-set.ts`), are CLI-only, LAN-forbidden and absent from
the Tauri allowlist, and `credentialSet` is refused in a demo root. `credentialSet` resolves the Vault key
from the grant's `credentials_json` server-side (an undeclared name refuses `ERR_EXTENSION_CREDENTIAL_UNKNOWN`,
no grant `ERR_EXTENSION_CREDENTIAL_NO_GRANT`), asks the owner exactly once under the frozen-set `vault.set`
type with the payload `{ extensionId, name }`, re-reads the grant after approval and writes only if it still
names the same key; the value and the key are never in the payload, the audit row, the response or an error.
A stored key is trusted only when it is the extension's own `ext.<serviceId>.<name>` key or the legacy key a
`CONTINUITY_TABLE` entry for that extension maps the name to (then the prompt payload also carries
`reusesConnector: <legacyServiceId>`); any other key refuses both methods `ERR_EXTENSION_CREDENTIAL_GRANT_INVALID`,
so neither can write or probe an arbitrary Vault key. After a successful set the extension's live
`mesh:ext:` client is stopped (best effort), so the credential takes effect on its next start.

## Extension runtime

**PR 3 of 4 shipped 2026-10-17** (invariant `I43`, static `D33(a)`; I42 widened to `ext_`; no migration). An approved extension runs as a
sandboxed MCP stdio server in a LAZY `mesh:ext:<serviceId>` slot of the lazy mesh: nothing starts at
boot, the first `connector.userMcpTools` / `connector.userMcpCall` on an `ext_` id starts it, and the
boot integrity pass (`verify-extensions.ts`, I16) must have run first. Every call is held to the I42
HITL prompt, and extension tools are not proposable on the I28 act door.

**Model access (PR 4 of 4, 2026-10-17).** An extension approved with `--model` is offered to the
engine agent through the user-MCP model path unchanged: `connectors/user-mcp-model-source.ts` (built in `gateway-main.ts`) pins `mcp_*` tool definitions (I42) and lists through
`listPolicyGatedModelAccessibleOwnerCodeServerIds` (user MCP `--model` ids, then
`listModelAccessibleExtensionGrants` — enabled, approved for the version and tree digest now
installed — minus signature-disabled extensions), evaluated behind one read of the shared
`user_mcp_model_access` lock-off, and each id's tools are listed through the mesh's
`listOwnerCodeServerTools`, whose `ext_` arm spawns through the verified path above. An extension
that fails verification is skipped with a warning, not offered. The stale filter exists so a merely
installed, out-of-date extension is not re-staged and refused on every turn. Rejected: a separate
`extension_model_access` capability (the owner chose one shared switch; a separate name would only
narrow and can be added later).

**Verify, then copy, then run.** Before every spawn `readVerifiedExtensionForSpawn` re-verifies the
extension row, the run grant, the manifest and entry hashes, the tree digest, I16 for publisher
manifests, entry containment and the re-resolved grants. The verified tree is then COPIED into a fresh
per-spawn stage `<sandboxDir>/ext-stage/<serviceId>/<uuid>` (`extensions/extension-stage.ts`), the
copy is re-digested, and the extension runs from the copy with the stage as its exact working
directory (`wrapServerSpecInCwd`). The install directory is not granted to the extension at all, so a
running extension cannot rewrite its own installed code. The copy exists because of Windows: Bun's
module loader opens each module requesting `FILE_WRITE_ATTRIBUTES`, which a read-only AppContainer
grant lacks (see [`sandbox.md`](../sandbox.md)). The stage is FRESH per spawn, and gateway-owned,
because Bun honours an undigested `bunfig.toml` preload, `.env` and `node_modules` in its working
directory: nothing written to a previous cwd reaches the next spawn, the stage's ancestors are granted
to no spawn, and an extension's declared write grants are its only persistence. The service spawns as
`ext.<serviceId>` (the policy id that keys the Windows AppContainer profile), and no per-policy leaf
is created for it.

**Org policy.** Under a signed org policy with a connector allowlist, the slot source refuses
`ERR_EXTENSION_RUN_POLICY` unless the `ext_` id is listed — the mesh's own policy filter attributes
tool keys to catalog connector ids only — before every spawn and again on every listing that reuses
a live client, which a tightened allowlist stops. A child that fails to start is caught through
Mastra's `listToolsWithErrors` (plain `listTools` swallows a per-server connect failure into an empty
map) and refused `ERR_EXTENSION_RUN_START_FAILED`, with its client stopped.

**The contract-version handshake (opt-in).** An extension whose verified manifest declares
`contractVersions` (`registry-format`'s `parseContractVersions`: canonical positive integers, no
duplicates) is spawned behind the gateway executable's `__nimbus-handshake` role
(`ROLE_SENTINELS.handshake`), placed between the MCP client and the `__nimbus-sandbox` wrapper:
`MCPClient -> __nimbus-handshake (unconfined) -> __nimbus-sandbox -> extension (confined)`.
`extensions/handshake-spec.ts` `wrapHandshakeSpec` builds it from the already-sandboxed spec, so the
role never replaces the sandbox (static rule D33(d)); the declaration comes from the verifier's own
parse of the manifest it checked on that spawn, never a second read. The role announces the
gateway's hello first (nimbus-sdk contract-version spec §5), holds the client's bytes until the
extension's hello arrives (30 s, timed from the wrapper's spawn), and checks it in order: no line,
more than 1 MiB before the hello's line end (blank lines skipped before it count; a stream-start BOM and the hello's own CR+LF do not) or a non-JSON line, `parseHello`, the hello against the manifest's own declaration
(`declaration-mismatch`), then the negotiation. On success it passes both directions through as raw
bytes; on a refusal it forwards nothing, writes `nimbus-gateway: handshake refused for <label>:
<token>` to stderr, writes the token to a per-spawn reason file under `<data dir>/extension-handshake`
(created owner-only when absent, gateway-owned, outside every grant, so the confined child cannot forge a reason), stops
the child, and exits 20. The slot reads that file after the failed start and refuses
`ERR_EXTENSION_RUN_HANDSHAKE` (`<serviceId> refused the contract handshake: <token>`) instead of
`ERR_EXTENSION_RUN_START_FAILED`, recording it in the service's health; if the reason file cannot be
written or read, the slot falls back to `ERR_EXTENSION_RUN_START_FAILED`, and the token is still on the
role's stderr line in the gateway log. The role's three env keys
(`NIMBUS_HANDSHAKE_DECLARED`, `NIMBUS_HANDSHAKE_LABEL`, `NIMBUS_HANDSHAKE_REASON_FILE`) are
wrapper-only, so the extension never sees them. A manifest that declares nothing spawns exactly the
chain it did before, with no handshake process: this departs from the spec's §4, under which an
absent field means `["1"]`, because the literal reading would break every installed extension.
Rejected: replacing `MCPClient` with the MCP SDK's client on a transport of our own (it rewrites the
slot's tool listing, error mapping and stop order), running the handshake inside the
`__nimbus-sandbox` wrapper (protocol logic in the confinement boundary, which would then have to pipe
the stdio it hands on today), and patching `@mastra/mcp`'s stdio transport.

A dev tree runs the role inline via `bun --no-env-file --no-install -e`; a compiled build runs
`nimbus-gateway.exe __nimbus-extension <entry>`. The compiled path is reasoned from a probe, not
exercised end to end, and the release build leaves Bun's compiled-executable `bunfig.toml`/`.env`
autoload on (it reads only the stage's digested files). A re-spawn waits for the previous child's disconnect to settle. `[extensions]
runtime` (default `true`) is a kill switch; off, nothing runs and `approveRun` refuses
`ERR_EXTENSION_RUNTIME_DISABLED`. A demo gateway runs none. The switch is read once at gateway start.
`extension.remove` stops a running extension and deletes its stage root and its `ext_` health row
(it called no stop hook before this PR); disable and revoke stop it through a re-pointed stop hook,
and revoke deletes the stage root after the stop. The auto-update consent payload carries a `runGrantNote` when a
grant exists (for an update to a starter pack, the note says the grant is removed instead), and the run consent payload's `runsFrom` field says the code runs from a verified
per-spawn copy.

**Not verified:** macOS and Linux were not run locally; the end-to-end test runs on those CI legs.

## Extension sync

**Shipped 2026-10-20** (Readwise unbundling pilot, PR 3; no migration, no new invariant). An approved
extension whose manifest declares a `sync` block (`contract: "1"`, `intervalSeconds`, `itemTypes`)
syncs into the local index through the ordinary `SyncScheduler`, so it is listed, paused, resumed and
forced like any connector.

**Two ids.** The *code-server* id is always the grant's `ext_<slug>` (`mesh:ext:` slot, I42/I43, every
`^ext_` check). The *index* id is what the scheduler, items, catalog, org policy and status use: the
bound legacy id (`readwise`) when the continuity table binds the extension (extension id + the
verified manifest's publisher key + a source root fingerprint equal to the official one), else the
same `ext_` id. `connectors/extension-sync/extension-identity.ts` derives both, from the row, the
installed manifest and the grant, on every read; nothing stores the binding as an authority. The
continuity table (`extensions/continuity/continuity-table.ts`) holds one entry, Readwise: legacy id
`readwise`, extension `com.nimbus.readwise`, the publisher key `wrUu5uyn3aS2efQOEAUd1eC6H3uqX/RwzIEqQHvAZ9A=`
and the official root fingerprint `6fb9beb2cf6bdc748c72c03b30b83a9a`, credential `token` mapped to the
legacy Vault key `readwise.token`. `validateContinuityEntries` also refuses a second entry for the same
extension id.

**One run, many pages.** `createExtensionSyncable` (`connectors/extension-sync/extension-syncable.ts`)
adapts the reserved `__nimbus_sync` tool (every `__nimbus_` tool is hidden from listings and refused
by `connector call`): one scheduler run loops pages through `mesh.callExtensionSyncTool` (60 s per
call, aborted on timeout; the 4 MiB result cap) within a 40-page / 5-minute budget, validates each
page (`sync-response.ts`: undeclared types and malformed or oversized items are dropped and counted,
a malformed response fails the run), writes each page in one batch, and returns `hasMore: false`, so
the run is ONE `sync.run` egress row (I29). A failure keeps earlier pages and does not advance the
cursor, with one exception: a page answering `rate_limited` or `unauthenticated` after at least one
committed page throws its `RateLimitError` / `UnauthenticatedError` with an optional `resumeCursor`
(the last committed page's cursor), which the scheduler writes to `scheduler_state.cursor` alone
before its usual arm. The run still reports rate-limited (with backoff) or unauthenticated (with the
lost-auth notification), never success, but the next run resumes after the committed pages instead
of re-walking them, so a limit that trips at the same page every run cannot pin the sync there. A
stop on the first page carries no cursor, and no bundled connector sets the field. Before every run, `preflight()` asks `SandboxRunner.canConfine` over the exact spawn policy
(`extensionSpawnPolicyForGrants`, pinned equal to the spawn manifest's) and the scheduler pauses with
the reason when it cannot. Configured-ness reads the grant's own credentials: while any is blank the
run returns before spawning and appends no row.

**Lifecycle** (`platform/register-extension-sync.ts`). The registrar keeps the scheduler's set equal
to "enabled, a live (non-stale) grant, a `sync` block": boot registration runs only after the
extension boot-integrity pass resolves and only when the runtime is on and the scheduler can run (a
demo-rooted gateway registers nothing, I41), through the same I22 policy filter as every mesh
syncable. `extension.approveRun`, `revokeRun`, `enable`, `disable` and an adopted `rehash` refresh it; an applied update
(`auto-update-init.ts`'s `withUpdateAppliedHook`, both directions) leaves the grant stale, so the
sync is unregistered and the index id paused with "updated to <version> — run `nimbus extension
approve <id>` to resume sync"; a later approval lifts exactly that pause and no other (an extension
with no `sync` block is never paused). Revoke and disable keep items. Unregistering is a CANCEL:
each registration carries a liveness token that unregister flips synchronously, and the syncable
checks it before every page call and again right before a returned page is written (no `await` in
between), throwing `ExtensionSyncCancelledError`; the scheduler, seeing its connector withdrawn
mid-run, records nothing after the run (no telemetry, health, notification or success hook). So a
run that outlives its registration neither calls (re-spawning the extension) nor writes.
`extension.remove` is the ONE removal path for an extension-backed connector: it unregisters, stops
the live client, then — while the row and grant still exist — purges under the index id (items,
scheduler and status rows, and every granted credential key, including a bound legacy key such as
`readwise.token`), then deletes the row. `connector.remove` refuses an extension-backed id (a bound
legacy id, or an `ext_` id with a grant) with `ERR_CONNECTOR_IS_EXTENSION`, since it would clear the
index while the slot and the grant lived on; pause, resume and sync stay allowed.

**Collision.** If a syncable is already registered under the index id, the extension's sync is NOT
registered and a warning is logged; a built-in is never replaced, and the registrar only ever
unregisters what it registered itself. Since the Readwise unbundling pilot's PR 7 the bundled
`readwise` connector no longer exists in the gateway, so for `readwise` this is only a guard.

**Bounds.** The extension's own requests to its granted hosts are not individually ledgered (I43);
the gateway's limiter cannot throttle them — the page budget, call timeout, interval and the network
grant are the bounds. A manifest that cannot be read loses the binding, so a bound extension's legacy
namespace is then not purged by `extension remove`. Dropped-item counts are logged, returned on the
run's `SyncResult`, and recorded: the scheduler writes their sum to `sync_telemetry.items_dropped`
(V73) on every telemetry row (0 for a run that reports none, and for a failed, rate-limited or
unauthenticated run), and `nimbus connector status <id> --stats` shows it as `itemsDropped` on each
of the recent telemetry rows (spec § 8.3's visibility clause). The end-to-end test
(`packages/gateway/test/e2e/extension-sync.e2e.test.ts`) runs a real gateway and the real sandbox, and proves the
credential reaches the confined child through its env by a digest the fixture returns.
