# nimbus-sandbox-helper (Windows)

AppContainer helper for the extension sandbox on Windows (I15).

This helper is **unprivileged**. `CreateAppContainerProfile`
is a per-user API and ACL edits inside the user's own profile need no elevation —
no privilege step is added by
installing Nimbus on Windows. `--check-caps` accordingly probes that AppContainer
profile creation **works** on this machine, not that a capability is **held**.

## The DACL lock

Every DACL read-modify-write the helper does (a spawn's grants, `--revoke-grants`, and the
sweep's revokes) runs under one per-session named mutex, `Local\nimbus-sandbox-helper-dacl`, held
only from `GetNamedSecurityInfoW` to `SetNamedSecurityInfoW`. Two helpers rewriting the same DACL
therefore never both read the old one: a grant cannot write back a DACL it read before a concurrent
revoke. A wait longer than 120 s fails the operation (grant exit `66`, revoke exit `1`); an abandoned
mutex is taken over. Proven by `test/integration/platform/sandbox/win32-dacl-lock.test.ts`.

## Modes

- `nimbus-sandbox-helper.exe --check-caps` — create a throwaway
  `nimbus-ext-probe-<pid>-<tick>` AppContainer profile (unique per invocation, so
  concurrent probes cannot delete each other's), delete it again, print `OK` and
  exit 0 on success. Otherwise print a reason to stderr and exit 1. Used by the
  Gateway startup probe.

- `nimbus-sandbox-helper.exe --list-profiles` — print every `nimbus-`-prefixed
  AppContainer moniker registered under the current user's mappings key, one per
  line, exit 0.

- `nimbus-sandbox-helper.exe --delete-profile <name>` — delete the named
  AppContainer profile. Exit 0 on success or if the profile is already absent.
  Refuses (exit 64) to delete anything outside the `nimbus-` namespace.

- `nimbus-sandbox-helper.exe --revoke-grants --profile <name> [--path <p>]…` — remove
  every **explicit** ACE the named profile's SID holds on each path (and, through
  `SetNamedSecurityInfoW`'s propagation, the inherited copies beneath it). The SID is
  derived from the name with `DeriveAppContainerSidFromAppContainerName`, so this works
  after `--delete-profile` too and never re-registers a profile. A path that no longer
  exists is success. Exit 0 when every path succeeded, 1 if any failed (each named on
  stderr; the remaining paths are still attempted), 64 on a usage error or a profile
  outside the `nimbus-` namespace.

- `nimbus-sandbox-helper.exe --sweep-orphaned-aces <path>…` — remove every explicit
  `ACCESS_ALLOWED` ACE on each path whose SID is an app-container SID (`S-1-15-2-*`)
  **and** has no subkey under the current user's Mappings key **and** does not resolve
  via `LookupAccountSidW`. Both checks must say "not there"; any other answer keeps the
  ACE. The Mappings key lists installed packages as well as Nimbus profiles, so a Store
  app's grant is never swept. Prints `removed <n> <path>` per path; exit 0/1/64 as above.

  ### Why grants must be released, and why the gateway drives it

  `grant_path` only ever **adds** an ACE, and deleting a profile does **not** remove
  one — it survives as an unresolvable `S-1-15-2-*` entry. Re-granting the SAME SID
  merges into its existing ACE, but every DISTINCT SID adds one, so a policy id that is
  new on every run (`exec-<id>`, `cu-terminal-<id>`) grew the DACL of every path that
  outlives the run — the runtime bin dir above all — by one ACE per run. Measured on a
  development machine at 1366 ACEs, where `SetEntriesInAclW` failed with 87 and every
  confined spawn refused.

  The release is run by the **gateway** when the helper process exits, not by the
  spawn mode after its wait: the gateway ends terminal sessions and timed-out executions
  by terminating this helper, so nothing after `WaitForSingleObject` would run on those
  paths. The boot-time sweep covers what a gateway crash leaves behind on the runtime
  paths.

- `nimbus-sandbox-helper.exe --profile <name> --cwd <path> [--capability internetClient]
  [--grant-read <path>]… [--grant-write <path>]… -- <argv…>` — the spawn mode. Creates
  (or derives) the named AppContainer profile, grants its SID the ACEs described below,
  assigns a Job Object with `JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE` so a crashed or killed
  helper cannot orphan the child, then `CreateProcessW`s `<argv…>` inside the container
  with stdio inherited from the helper. The helper waits on the child and exits with the
  child's own exit code (see the exit-code contract below — `65`–`68` are reserved for
  helper-originated failures that occur before the child ever runs).

  ### ACL grants — leaf and explicit policy paths only, nothing else

  The helper grants exactly two kinds of path, both fail-closed, and **nothing above
  them**:

  | What | Rights | Inheritance | On grant failure |
  |---|---|---|---|
  | `--cwd` (the leaf) | Read + Execute + Write | `SUB_CONTAINERS_AND_OBJECTS_INHERIT` | **fail closed** — aborts the spawn with exit `66` |
  | `--grant-read` / `--grant-write` paths | Read+Execute, or Read+Execute+Write | `SUB_CONTAINERS_AND_OBJECTS_INHERIT` | **fail closed** — aborts the spawn with exit `66` |
  | `--grant-write-dir` paths (a directory the gateway DECLARED one: a user MCP server's owner-approved write grant) | Read + Execute + Write (no `DELETE`, no `FILE_DELETE_CHILD`: the child can create and change, not delete or rename) | `SUB_CONTAINERS_AND_OBJECTS_INHERIT` | **fail closed** — exit `66`, also when the path is missing, is not a directory, or is a reparse point (a junction, a symlink) |
  | anything else (`--cwd`'s ancestors, policy paths' ancestors) | — (no grant, ever) | n/a | n/a |

  The leaf and a policy path both inherit because each one's whole subtree is what it
  promises — the leaf is the working directory, a policy path means its subtree. Both are
  promises the policy made to the child, so a grant failure there (ACL write fails —
  including on a filesystem without ACL support such as FAT32/exFAT or a network share,
  or a plain access-denied) aborts the spawn with exit `66`. The helper never falls back
  to spawning unconfined: a policy path the child cannot read is a failure to enforce the
  policy, not a warning. A policy path's own ancestors get no grant either, because
  Windows bypasses traverse checking by default, so a known full path opens without
  listing rights on the way down — confirmed by hand against a real AppContainer
  spawn, not assumed.

  **There used to be a third category — granting each ancestor of `--cwd` read/list
  rights, so Bun's upward `package.json`/`bunfig.toml` search could enumerate each level —
  and it has been removed entirely, not merely made best-effort.** Two independent
  problems, not one: modifying the DACL of directories the helper does not own (a
  connector's `%LOCALAPPDATA%`, `AppData`, or the user's home directory) is itself a
  persistent, user-visible side effect on paths outside Nimbus's control, wrong on its own
  terms regardless of speed; separately, on at least one production-shaped tree that walk
  was measured to hang indefinitely (`icacls.exe` reproduced the same hang independently
  of this helper's code — root cause unconfirmed, not chased, since the removal makes it
  moot). The grant policy is now exactly the leaf plus explicit `--grant-read`/
  `--grant-write` paths; ancestors of `--cwd` are never touched.

  **Consequence: a sandboxed Bun child loads code only from a path it may write**, because Bun
  opens each module asking for `FILE_WRITE_ATTRIBUTES` (`docs/sandbox.md`, known limitation).
  The error below was first read as a startup failure, which that section records as wrong: A `--cwd` nested under `%LOCALAPPDATA%`
  (`...\Nimbus\extensions\<ext>\workdir`, the production shape — not a shallow path, which
  hid this from an earlier design spike), with a minimal `package.json` placed directly in
  that leaf and zero ancestor grants, produced this from a real spawn:
  ```
  error loading current directory
  error: An internal error occurred (CouldntReadCurrentDirectory)
  ```
  exit `1` — Bun's own exit code, not one of this helper's `65`–`68`, so the helper itself
  spawned the child successfully; Bun's own startup is what fails. A `package.json` at the
  leaf does not let Bun's search stop there — whatever Bun does at startup needs more than
  the leaf regardless. A plain Win32 console app with no such upward-search behavior (e.g.
  `powershell.exe`) spawns and runs fine through the identical helper invocation at the
  identical `%LOCALAPPDATA%` path with the identical zero ancestor grants, which isolates
  this to Bun's own startup requirement, not a generic AppContainer or Windows limitation.
  Relocating `--cwd` to work around this is out of this helper's scope (it belongs with
  whatever chooses the working directory — `assemble.ts`, the installer, or Task 5's
  `win32.ts`) and is deliberately not attempted here.

  ### Argv quoting

  The child's command line is rebuilt from `argv` — Windows has no `execv`-with-argv-array,
  only a single command-line string that the child's CRT re-splits. Naive
  `"arg1" "arg2"` quoting corrupts two reachable cases: an argument containing a literal
  double quote (a user-registered MCP server's `args_json` can carry one — see
  `connectors/user-mcp-store.ts`), and an argument ending in a backslash (any
  Windows directory path, e.g. `C:\dir\`), which would otherwise escape the closing quote
  and swallow the next argument. The helper implements the exact inverse of
  `CommandLineToArgvW`'s parsing rules: a run of backslashes is literal unless it precedes
  a double quote or the argument's closing quote, in which case each backslash doubles;
  a literal double quote is escaped as `\"`.

## The child's console

The child is created with `CREATE_NO_WINDOW`: a console of its own, with no
window, that no other process is on. A process on a shared console can send
Ctrl+C or Ctrl+Break to every other process on it, and a sandboxed child on its
launcher's console was measured to end the launcher that way.

The one exception is a stream that is this helper's console itself. Nimbus never
launches the helper that way: the sandbox wrapper passes a pipe in place of a
console and copies it, and the Windows runner refuses a launch that would hand a
console down (`platform/sandbox/console-streams.ts`). The exception is what a
launch by hand, outside the runner, gets. A handle of one console cannot be
written from a process on another (`ERROR_INVALID_HANDLE`, measured), so there
the child stays on the helper's console. `is_console_handle` tells a console
from the NUL device, a pipe and a file with `GetConsoleMode`, which needs read
access to the handle; a write-only console handle is therefore treated as not a
console, and the child's writes to it fail.

## Exit-code contract

The helper cannot `execv` on Windows — it must wait on the child and propagate
its exit code — so helper-originated failures share the code space with the
child's own exit codes. Resolve this the way `sandbox-wrapper.ts` already does:
**stderr is authoritative**, every helper-originated line is prefixed
`nimbus-sandbox-helper:`, and the codes below are a hint, not a guarantee.

| Code | Meaning |
|---|---|
| 64 | usage error |
| 65 | AppContainer profile create/derive failed, or the `internetClient` capability SID could not be allocated (`AllocateAndInitializeSid`) |
| 66 | ACL grant failed — path is on a filesystem without ACL support, or access denied |
| 67 | Job Object creation or assignment failed |
| 68 | process-thread attribute list setup failed, or `CreateProcessW` itself failed |
| other | the child's own exit code |

## Build

```powershell
bun run build:sandbox-helper:win32
```

Compiles with MSVC (`cl.exe`) via `scripts/build-sandbox-helper-win32.ps1`, which
locates the toolchain through `vswhere.exe` — no Developer Command Prompt
required. `/W4 /WX` mirrors the Linux helper's `-Wall -Wextra -Werror`.

The build above writes `nimbus-sandbox-helper.exe` into this directory
(`src-native/sandbox-helper-win32/`), **not** beside `process.execPath` — that is where
`win32.ts`'s `helperPath()` resolves it by default in a packaged install
(`join(dirname(process.execPath), "nimbus-sandbox-helper.exe")`), which for a
contributor running `bun run` from source is nowhere near this directory. Set
`NIMBUS_SANDBOX_HELPER_PATH` to the built binary's path (`helperPath()` checks it first,
before the default) to point a locally-run Gateway at a helper you just built without
installing anything — e.g.
`$env:NIMBUS_SANDBOX_HELPER_PATH = (Resolve-Path .\nimbus-sandbox-helper.exe)`. CI uses
the same override (`sandbox-wrapper-spawn.test-helpers.ts`'s `WIN_HELPER`); the Linux helper
honors the analogous env var the same way (`linux.ts`'s `HELPER_PATH`).

## Design

See `docs/sandbox.md` § Windows.
