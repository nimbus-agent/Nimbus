# Cross-Platform Architecture

Part of [Nimbus Architecture](../architecture.md).

Nimbus treats Windows 10+, macOS 13+, and Ubuntu 22.04+ as equally supported, first-class targets (Ubuntu 22.04 for source builds only: the pre-built Linux binaries need glibc ≥ 2.39, i.e. Ubuntu 24.04+ — see [`cross-platform.md`](../cross-platform.md)). Every PR runs a full gate on Ubuntu (`pr-quality`: typecheck, Biome, build, tests, Vitest; the Rust fmt/clippy leg runs only when `packages/ui/src-tauri/` changes), plus one macOS and one Windows leg (`pr-quality-cross-platform`) that run the same whole-repo `bun test` paths as the push matrix. Every push to `main`/`develop` runs the same suite on all three platforms in parallel. An optional PR desktop build check (`tauri build`, then the sidecars and the packaged CLI and gateway) runs when the PR has the `ci:e2e-desktop` label **and** touches `packages/ui/`. Platform-specific code never leaks into business logic.

## Platform Abstraction Layer (PAL)

All platform-divergent behaviour lives in `packages/gateway/src/platform/`. The Gateway resolves the correct implementation at startup via dependency injection. Business logic is never aware of which platform it is running on.

```typescript
// packages/gateway/src/platform/index.ts
import { platform } from "os";

// Abridged; the interface is in `platform/types.ts`.
export interface PlatformServices {
  vault: NimbusVault;
  ipc: IPCServer;
  paths: PlatformPaths;
  autostart: AutostartManager;
  notifications: NotificationService;
}

export async function createPlatformServices(paths: PlatformPaths): Promise<PlatformServices> {
  switch (platform()) {
    case "win32":  return (await import("./win32.ts")).create(paths);
    case "darwin": return (await import("./darwin.ts")).create(paths);
    case "linux":  return (await import("./linux.ts")).create(paths);
    default:       throw new Error(`Unsupported platform: ${platform()}`);
  }
}
```

## Platform Divergence Table

| Concern | Windows 10+ | macOS 13+ | Ubuntu 22.04+ |
|---|---|---|---|
| **IPC transport** | Named Pipe (`\\.\pipe\nimbus-gateway`) | Unix Domain Socket | Unix Domain Socket |
| **Secrets** | Windows DPAPI (`CryptProtectData`) | Keychain Services | Secret Service API (libsecret) |
| **Autostart** | Desktop app login item; the gateway's `AutostartManager` is a no-op stub | Same | Same |
| **Config dir** | `%APPDATA%\Nimbus` | `~/Library/Application Support/Nimbus` | `~/.config/nimbus` (XDG Base Dir) |
| **Data dir** | `%LOCALAPPDATA%\Nimbus\data` | `~/Library/Application Support/Nimbus` (shares the config root; no `/data` segment) | `~/.local/share/nimbus` |
| **Extensions dir** | `%LOCALAPPDATA%\Nimbus\extensions` | `~/Library/Application Support/Nimbus/extensions` | `~/.local/share/nimbus/extensions` |
| **Notifications** | Windows PowerShell 5.1 + WinRT `ToastNotificationManager` (spawned by the gateway) | `osascript` `display notification` (attributed to Script Editor) | `notify-send`, else `gdbus` → `org.freedesktop.Notifications` (needs a session bus and a running notification server) |
| **Shell setup** | User `PATH` (`HKCU\Environment`) | `~/.zshrc`, `~/.bash_profile`, `~/.bashrc` or `~/.profile` | The same files |
| **CI runner** | `windows-2025` | `macos-15` | `ubuntu-24.04` |
| **Release artifact** | `.zip` + `.msi` (currently unsigned)¹ | `.tar.gz` + `.pkg` (currently unsigned)¹ | `.deb` / `.rpm` (GPG-signed apt/yum repo) + AppImage + tarball |

¹ macOS and Windows installers currently ship unsigned; integrity is provided by the GPG-signed `SHA256SUMS.asc` manifest (and `SHA256SUMS-desktop.asc` for the desktop app). macOS Developer ID signing and notarization are built (Phase 9 slice 7a, 2026-12-11) and inert until the owner's Apple secrets exist ([`signing-keys.md` § macOS Developer ID](../release/signing-keys.md#macos-developer-id)); Windows Authenticode signing is deferred (owner, 2026-12-11). See [`signing-keys.md`](../release/signing-keys.md#v010-signing-cut-line).

## Platform Path API

```typescript
// packages/gateway/src/platform/paths.ts
export interface PlatformPaths {
  runtimeDir: string;     // gateway.json, IPC proof key, desktop update record, downloaded models
  baseConfigDir: string;  // the profile marker and the profile settings files
  profile: PlatformProfile; // { name, separate, source, scope? }, chosen once at boot
  configDir: string;      // nimbus.toml
  dataDir: string;        // SQLite DB, embeddings
  logDir: string;         // structured JSON logs
  socketPath: string;     // IPC socket or named pipe path
  extensionsDir: string;  // installed third-party extension packages
  tempDir: string;        // ephemeral working files
  sandboxDir: string;     // per-policy sandbox working directories
  demo?: true;            // set only by the demo-root resolvers (I41); see below
}
```

`runtimeDir` and `baseConfigDir` are where every client looks, so they do not depend on the chosen
profile; today they equal `dataDir` and `configDir`. The gateway resolves the paths and the profile
once, before anything else (`platform/boot-paths.ts`), and `gateway.json` records `profile` and
`dataDir` beside the pid and socket. A profile that cannot be opened stops the boot, logged under
`<runtimeDir>/logs`. The CLI mirrors this in `packages/cli/src/paths.ts`: `getCliBasePaths()` never fails on
the profile and has no `configDir` or `dataDir`; `requireProfilePaths()` is for a command that opens
the profile's files. `scripts/parity/platform-paths.parity.test.ts` holds the two equal, and
`scripts/structure-audit/invariants/profile-paths.ts` lists who may name the two folders.

**The demo root (`NIMBUS_DEMO=1`, the CLI's global `--demo`).** A second, throwaway Nimbus inside
`<dataDir>/demo`, resolved by `platform/demo-root.ts` (mirrored in `cli/src/lib/demo-root.ts`, held
equal by `scripts/parity/demo-root.parity.test.ts`). Every config/data/log/extensions path moves into
that subtree (an explicitly exported `NIMBUS_GATEWAY_LOG_PATH` on a direct gateway launch is the one
log-path exception; `nimbus --demo start` always overrides it), `tempDir` becomes `<tmpdir>/nimbus-demo`, and the IPC endpoint gets a demo name (hashed
from the demo root on every OS — Windows pipes are machine-global, and a unix socket's directory can
be shared by two demo roots). The resolvers mark the result
`PlatformPaths.demo = true`, and that field — never the env var — is the one signal the rest of the
gateway reads: the vault factory returns an in-memory `EphemeralVault`, and `platform/demo-boot.ts`
switches off the Windows AppContainer boot reap and the env-selected HTTP/metrics sidecars, the three
pieces of host-global state path isolation cannot reach. Rationale and bounds:
`SECURITY-INVARIANTS.md` § I41.

**The demo gateway is inert.** `platform/demo-boot.ts`'s `bootPolicyFor(paths)` returns one boolean
per host-global boot action — `syncScheduler`, `updaterStartupCheck`, `telemetryFlush`,
`embeddingRuntime`, `extensionsAutoUpdate`, `chatops`, `osNotifications`, plus the two above — every one of them `!demo`, and
every consumer derives it from `PlatformPaths.demo`, never the env var, though not all by the same
route. `assemble.ts`'s `assemblePlatformServices` computes `const bootPolicy = bootPolicyFor(paths)`
once and threads that value to the reap, the sidecars, `updaterStartupCheck` and `telemetryFlush`;
`createSchedulerWithMesh` (`syncScheduler`) and the extension auto-update wiring
(`extensionsAutoUpdate`) each call `bootPolicyFor(paths)` again on the same `paths`;
`embedding/create-embedding-runtime.ts` calls it on the `paths` it is handed at boot; and
`ipc/index-reembed-rpc.ts` calls it on a narrowed `{ dataDir, runtimeDir, demo }` that
`ipc/server/dispatchers.ts` builds from `ctx.options.demo` — which `assemble.ts` set from
`paths.demo === true` when it built the IPC server — because the model-download decision has two
entry points, boot and a live `index.reembed` call. A demo-rooted gateway therefore skips all of them. The sync
scheduler is the one that cannot
simply be skipped: `createSchedulerWithMesh` also builds the connector mesh and the
glossary/decisions/ownership refreshers, which ~15 other type sites assume exist, so a demo gateway
still **constructs** the scheduler — with `syncDisabled`, registering no syncable, and never calling
`start()`. `syncDisabled` is a real chokepoint inside the scheduler itself, not a boot-time
convenience: `tick()`/`pump()` no-op and `forceSync` refuses with `ERR_SYNC_DISABLED`, keyed on that
constructor option rather than on whether `start()` was ever called — `tick()`/`pump()` otherwise
return early only on `stopped`, and every finished job's own `.finally` calls `tick()`, so an
unstarted-but-not-disabled scheduler would re-animate its own schedule the first time anything ran
one job on it. `ipc/server/demo-gate.ts`'s `demoRefusal(method)` is the separate IPC-layer gate: an
allow-list of three `connector.*` reads plus a deny-list (`vault.set`, `vault.delete`, `data.import`,
`extension.install`, `extension.approveRun`, `extension.revokeRun`, `extension.credentialSet`, `extension.eval`,
`migration.accept`, `migration.decline`, `migration.retry`, `pack.install`, `pack.remove`, `trust.refresh`, the other
writes in `DEMO_REFUSED_METHODS`, and every `registry.*` and `iac.*` method), returning `ERR_DEMO_FORBIDDEN` (`-32000`) for everything else
under `connector.*` — so a connector method added later is refused until someone decides otherwise,
rather than silently becoming a way to bring real credentials into a root labelled "not your data".

**`demo.seed`.** `ipc/demo-rpc.ts`'s `dispatchDemoRpc` is the inner, pure dispatcher for the `demo.*`
namespace; it is reachable at all only through `ipc/server/dispatchers/local-surface-rpcs.ts`'s `tryDispatchDemoRpc`,
which claims the namespace exclusively when `ctx.options.demo === true` — an ordinary gateway never
routes into `demo.*`, and the method is additionally LAN-forbidden and absent from the Tauri
allowlist, so it is CLI-only on a demo-rooted process. `demo.seed` calls `demo/seed.ts`'s
`seedDemoCorpus`, which refuses with `ERR_DEMO_ALREADY_SEEDED` (`-32010`) against a non-empty
`item` table — a second, structural guard independent of the IPC routing above, since an
already-seeded (or, in principle, real) index must never be silently truncated and reseeded.
It returns the three tour steps as `TourStep[]` built by `agents/_lib/tour-plan.ts`'s
`tourStepFor` — the same construction `tour.plan` uses, so the printed command and the executed
argv cannot drift — plus `t0`, the gateway clock when seeding finished.

**The corpus.** `demo/corpus/acme.ts` builds a fixed, fictional "Acme" org — one connected storyline
(a ticket → its PR → a deploy → the incident it causes → the same-service incident three weeks
earlier) that every tour brief reaches from a different angle, plus enough background data for the
non-tour agents. Two rules keep it inert data rather than a rehearsal for a real leak: every
timestamp in the corpus is an **offset** from the seed's `nowMs`, never an absolute epoch number, so
the whole org always looks like it happened relative to today; and every email, URL, and domain ends
in `.example` (RFC 2606). `demo/seed.ts`'s `seedDemoCorpus` writes the corpus (its rows through
`demo/seed-rows.ts`) through the **same production write APIs a real connector sync would use** —
`upsertIndexedItem`, `insertPerson`, `upsertBlameLines`, `annotateDeployment` with
`graphAnnotatedDeployment`, plus a live run of the `runOwnershipPass` /
`runGlossaryPass` / `runDecisionPass` extraction passes — rather than hand-crafted rows, so the
graph edges, blame rollups, deployment/DORA rows, and glossary/decision extractions the demo ships
with come from the same populators a real sync would drive, not a copy that could silently drift
from what those populators actually do. It also writes the demo's own `nimbus.toml` (embedding and
the updater both disabled, one `[[filesystem.roots]]` pointing at a workspace of seeded files under
the demo root) and, last, the seed marker `<dataDir>/demo-seed.json` (`{ corpus: "acme", version: 1,
seededAtMs }`) that `nimbus demo`'s banner reads to report seeded/stale/unseeded.

**The incident-debt storyline** (`demo/corpus/acme-debt.ts`, written by `demo/seed-debt.ts`) gives
`incident.debt` something to list: two files in `acme/payments`, each pointed at by two resolved incidents
whose pull request was deployed 20 minutes before the incident opened — inside the change lane's
60-minute window — and not committed to since. `src/charges/refunds.ts` (incidents 80 and 50 days ago)
shows for `{ since: 90, untouched: 30 }`; `src/payouts/schedule.ts` (300 and 220 days ago) shows for the
defaults. The records are assembled by the engine's own `assembleOne`, so each change lane names its pull
request the way a live Gateway's would, and the pull requests' files go through `recordPrChangedFiles`.
Two things are written directly rather than by a pass, because no pass that would write them runs at
seed time: the `workspace --tracks_remote--> repo` edge and the two files' `source_file` / `symbol`
entities, through the graph writers (the ownership pass runs without git and so clears the edge, which is
why this step runs after it; no symbol pass runs at all). And the workspace becomes a **real git
repository** (`demo/seed-debt-git.ts`): one commit per corpus commit, oldest first, each writing the
lines it blames, so `git log` dates match the corpus and the final tree is the seeded files. Git runs cut
off from the owner's setup — no system or global config, no template, hooks or signing, no window — and
the `origin` it adds is never fetched. When git is missing or fails, the partial `.git` is removed and the
seed goes on; `incident.debt` then names the workspace as not a repository. A demo Gateway never syncs,
so nothing re-reads that repository into the index over the seeded blame.

**`nimbus demo`'s recreate-then-seed flow** (`packages/cli/src/commands/demo.ts`) is what ties the
above together for an evaluator: stop any running demo gateway, delete the demo root outright (the
seeder above never truncates, so re-seeding means rebuilding), start a fresh demo gateway, call
`demo.seed`, **restart** the demo gateway a second time (so every config-time read — `me`,
filesystem roots, DORA service bindings — sees the `nimbus.toml` the seeder just wrote, since a live
gateway does not re-read those at runtime), fire the demo page (`demo.firePage`), then run the three
seeded steps (`oncall` → `why` →
`owners`) through the CLI's shared `runTour` and close on the locality panel (`printLocalityPanel`,
`packages/cli/src/lib/locality-panel.ts`) unless `--no-tour` is given.
