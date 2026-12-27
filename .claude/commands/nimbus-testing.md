---
name: nimbus-testing
description: >
  Complete testing reference for Nimbus: which test layer to use, file naming/location,
  coverage gates, isolation rules, and ready-to-use patterns (HITL, IPC, Vault, connectors,
  UI components, E2E CLI). Use when writing a test, deciding where it belongs or which tool
  to use, checking coverage requirements, mocking the Gateway, or choosing integration-vs-unit.
  Consult before writing any test file.
---

# Nimbus Testing Reference

## Five-Layer Pyramid

| Layer | Tool | Scope | Speed | When to use |
|---|---|---|---|---|
| **1. Unit** | `bun test` | Single module, no I/O | Milliseconds | Logic, invariants, pure functions, HITL set membership |
| **2. Integration** | `bun test` + real SQLite | Multi-module, real DB | Seconds | Index queries, sync cycles, extension loading, Vault contracts |
| **3. E2E CLI** | `bun test` + Gateway subprocess | Full CLI → Gateway → mock MCP | Seconds–minutes | Command flows, connector auth, HITL round-trips |
| **4. UI Components** | Vitest + Testing Library | React components (jsdom) | Seconds | Tauri pages/components; use when `bun test` can't (no jsdom) |
| **5. E2E Desktop** | `bun test` on a built app | The bundle: sidecars, packaged CLI and gateway | Minutes (after a build) | What `tauri build` produced, no window driven; runs on a push to `main` that changed `packages/ui/` and nightly (a release tag does not run it), and on a PR only with the `ci:e2e-desktop` label |

**Pick the lowest layer that can meaningfully test the behaviour.** Unit first, integration only when DB state matters, E2E CLI only when the full Gateway process is required.

---

## File Naming & Location

**Colocation is the default, and it is the majority.** ~1,225 test files sit next to the code they test as `packages/*/src/**/<module>.test.ts`; ~366 live under a package's `test/` tree (counted 2026-10-03). A new unit test for a source module goes **beside that module**, not into `test/unit/`:

```
packages/gateway/src/engine/executor.ts
packages/gateway/src/engine/executor.test.ts        ← here
```

Every engine test lives in `packages/gateway/src/engine/` — `packages/gateway/test/unit/` has **no** `engine` subdirectory at all. Its actual subdirectories are `auth`, `config`, `connectors`, `db`, `deployment`, `ipc`, `metrics`, `people`, `preflight`, `sync`, `telemetry`; that tree is for tests that are not about a single source module (multi-module integration, fixture-heavy, or subprocess-driven):

```
packages/<pkg>/test/
  unit/<subsystem>/<module>.test.ts        e.g. ipc/deployment-rpc.test.ts
  integration/<subsystem>/<module>.test.ts e.g. db/migration-v28.test.ts
  e2e/scenarios/<scenario>.e2e.test.ts     e.g. scenarios/decisions.e2e.test.ts
```

UI tests (Vitest) are grouped by kind — there are **no** flat files directly under `packages/ui/test/`:
```
packages/ui/test/
  components/   e.g. components/GatewayOfflineBanner.test.tsx, components/hitl/HitlPopupPage.test.tsx
  hooks/  ipc/  layouts/  lib/  pages/  providers/  store/  e2e/
```

**Verify before you place a file.** These trees move; `ls` the sibling directory and copy whatever the neighbours do rather than trusting the shape above.

**Rule:** the test file lives in the same package as the code it tests. Never reach across packages in a test.

### Long test files: split by topic, share through `testing/`

A new file must be under 500 lines and a listed one never grows (`bun run audit:file-size`), tests included. Split a long test file by topic, not by size:

```
packages/gateway/src/ipc/registry-rpc.test.ts                      ← the first topic keeps the name
packages/gateway/src/ipc/registry-rpc.install.test.ts              ← one file per further topic
packages/gateway/src/ipc/testing/registry-rpc.test-helpers.ts      ← what they share
```

- `x.<topic>.test.ts` still matches every glob for `x`, and `bun test packages/gateway/src/ipc/registry-rpc.` (with the final dot) runs all the parts. Use that form in a script or a workflow step instead of one file name.
- Shared per-test state goes into one function of the helper, `setup<Module>Tests()`: it registers the hooks and returns an object whose getters read the current value. A file calls it once at its top level (or at the top of a `describe`) and reads `fixture.db`, never a copy taken before the hook ran.
- **Never import from another `.test.ts` file**: Bun would register the imported file's tests a second time.
- Nothing at a helper's top level may need cleaning up. In CI's Linux run the files of one process share modules, so the first file's `afterAll` would close what the next one still uses.
- A helper that loads a command module must import `cli-mocks.ts` before it, as the test files do.
- Under a package's `test/` tree the helper sits beside the tests; under `src/` it goes into `testing/`. `audit:boundaries` (`production-no-import-test-support`) refuses an import of either from shipped code.
- An invariant test follows the same scheme: `iNN-<slug>.<topic>.test.ts`, and each file has a describe for its invariant (`scripts/structure-audit/check-invariant-test-layout.test.ts`).

---

## Coverage Gates

**The live list is `SCOPE_GATES` in [`scripts/coverage-floor/check-scopes.ts`](../../scripts/coverage-floor/check-scopes.ts) — read it, do not trust a copy.**

This section used to hold a nine-row table. It had drifted badly: three of its rows named scopes that do not exist (`engine.askStream streaming path`, `Data export/import + audit chain`, `New subsystems`), and it omitted **nineteen** of the twenty-four scopes then enforced (twenty-three today: the `MCP connectors` scope left with the connectors in #1347). A hand-maintained duplicate of two dozen numbers is a drift generator, so it is deliberately not reproduced here.

Two gates, run by `audit:coverage-scopes` over the merged lcov:

- **Per-scope floors** — `SCOPE_GATES` maps a path glob to a minimum. A scope whose glob matches **zero** files FAILS rather than passing vacuously; that is the bug the gate was rebuilt to close.
- **Per-file ratchet** — `audit:coverage-floor`, **≥ 85% line AND ≥ 80% branch** (two separate constants, `FLOOR_PCT` / `BRANCH_FLOOR_PCT`).

Both denominators are non-exempt files only. Neither is enforced by the `test:coverage:*` scripts: their `--coverage-threshold-lines` flag **does not exist in Bun** and is silently ignored, and `bunfig.toml`'s `[test] coverage = false` suppresses collection anyway. `audit:coverage-floor` is **CI-Linux-authoritative** — a Windows run reports false violations.

---

## Isolation Rules (non-negotiable)

- **Every integration test gets a fresh temp dir + fresh SQLite DB.** Never share DB state between tests.
- **Unit tests have zero I/O.** No file system, no sockets, no real Vault calls.
- **E2E CLI tests use mock MCP servers.** Never call real cloud APIs in automated tests.
- **UI tests mock the Tauri `invoke` bridge.** Never open a real Gateway socket.
- **Vault in tests:** use the gateway-internal `MockVault` (`packages/gateway/src/vault/mock.ts`) — never the real DPAPI/Keychain/libsecret in unit or integration tests.

---

## Test shapes that go red only in CI

The CI runner is **~13–18× slower than a dev machine** at temp-dir SQLite work and shares a host
with other tenants. Two shapes pass locally on every run and fail in CI on some runs. Both have a
correct version — the fix is never to delete the test.

### Wall-clock assertions: guard the numerator, not just the denominator

Timing tests are the only thing that catches quadratic backtracking (a correctness test never
will), so the pattern stays. But an assertion like this is not measuring what it claims:

```ts
// Flags a ReDoS regression — and also a GC pause, a noisy neighbour, or a cold JIT.
expect(last / Math.max(first, 0.5)).toBeLessThan(16);
```

Flooring `first` protects against a *fast* baseline manufacturing a huge ratio. Nothing protects
against a slow `last`: one 8 ms scheduling stall on an operation whose true cost is 0.5 ms blows a
16× ceiling with the algorithm completely unchanged. That is a real macOS-leg failure
(`decisions/cue-mining.test.ts`, 2026-08-21).

- **Take the minimum of N repeats per size**, not a single sample. A stall inflates a measurement;
  it never deflates one, so `min` is the noise-robust estimator here.
- Floor **both** ends, and prefer a ceiling wide enough that only a complexity-class change trips
  it — the signal you want is 100×, not 16×.
- Assert the *shape* over ≥3 doublings rather than an endpoint ratio, so one bad sample can't
  carry the verdict alone.

### Sandboxed child processes get no ambient OS facilities

Sandbox grants are **leaf-only and deliberate** — do not widen a policy to make a test pass. That
means a child spawned through the wrapper cannot reach anything the policy did not name, including
things that look like language built-ins:

```ts
// Windows leg: exits 0, writes nothing, and stderr says
// "ConvertTo-Json is not recognized" — the cmdlet lives in Microsoft.PowerShell.Utility,
// which PowerShell auto-loads from $PSHOME\Modules, a path the policy does not grant.
IS_WIN ? "$args | ConvertTo-Json -Compress" : "process.stdout.write(JSON.stringify(...))"
```

The symptom is a **status 0 with empty stdout**, then a downstream `JSON.parse` failing with
`Unexpected EOF` — the parse error names the wrong culprit entirely. Write sandboxed child programs
against only what the policy grants, and assert on the child's `stderr` before parsing its `stdout`
so the failure names itself.

### A green cross-platform leg may have retried

Both retry wrappers (`ci.yml`, `_test-suite.yml`) run `scripts/ci/test-with-retry.ts`, which
retries ONCE — only the failed files when the JUnit accounts for every failure, the whole command
otherwise — and emits a `::warning title=Retry masked a failure::` SUMMARY annotation (attempt-1
failure count and the retry plan; it names no test). The per-test annotations are `Flaky test`
warnings, emitted only for an attempt-1 failure the retry's JUnit report shows passing, and none
when the retry left no report. A job that is green but mysteriously slow probably paid for a retry (a whole-command one if
a failure could not be attributed). An attempt silent for 5 minutes is killed as hung
(`--silence-seconds=300`). **Read the annotations on a green
job**, not just the conclusion.

---

## Awaiting an unref'd timer hangs the file when it runs alone on Windows

Some production timers are `unref()`'d: the federation consent broker's TTL safety-net on purpose,
so a pending consent never holds the gateway open; the preflight runner's kill timer too, though in
production the child it guards is a ref'd handle until it exits. A test that awaits a promise only
such a timer can settle, with fakes in place of whatever keeps the loop alive in production — or
only an `AbortSignal.timeout()`, whose timer is unref'd too — passes on Linux and in the whole-repo
run, yet `bun test <that file>` on Windows spins one core at 100% forever and never prints a
result. Measured on Bun 1.3.14, what CI's `1.3` pin resolves to: Windows services every JS timer
through one libuv timer that is ref'd only while some ref'd JS timer exists, and the promise wait
does not drain due timers by itself the way the POSIX loop does, so neither the unref'd timer nor
`bun test`'s own per-test timeout ever fires. The combined run passes only because an earlier file
happens to leave a ref'd handle alive. Bun 1.4.2 no longer hangs here, so this section, and the
helper below, can go once the repo moves to Bun 1.4.

Await it through `awaitHoldingEventLoop` (`packages/gateway/src/testing/hold-event-loop.ts`), which
holds one ref'd interval until the await settles or the test ends, whichever comes first: the
production timer stays unref'd and stays the only thing that settles the promise, and a test that
times out cannot leak the hold into the tests after it. Prefer it to dropping a deliberate
production `unref()` or to resolving the promise by hand — both stop the test from exercising the
real timer. To check a suspect file, run it alone under a hard cap (`timeout 60 bun test <file>`
from Git Bash): exit 124 with no pass/fail line, after a minute of one core at 100%, is this hang.

A timer merely left PENDING is a different matter and hangs nothing: `bun test` exits with timers
still pending, ref'd or not (measured on Windows and Linux, Bun 1.3.14). Clear it anyway, because a
ref'd one keeps the loop alive for every later test in the process, which is exactly how this hang
gets hidden in a combined run. Until 2026-10 several comments in the gateway and in
`.claude/agents/` blamed a pending timer for hanging `bun test` teardown; that was measured false
and they were corrected.

---

## Patterns by Subsystem

### HITL Executor (unit)

Test that the `HITL_REQUIRED` set contains what it should, and that the gate fires before any connector call. `executor.ts` exports the `HITL_REQUIRED` frozen set and the `ToolExecutor` **class** (there is no singleton `executor` and no `.run()` — instantiate `ToolExecutor` and call `.gate(action)`, where `action` is a `PlannedAction` `{ type, payload }`):

```ts
import { HITL_REQUIRED, ToolExecutor } from '../../engine/executor.ts';
import { NULL_EGRESS_SINK } from '../../egress/egress-ledger.ts';

describe('HITL gate', () => {
  it('requires consent for write actions', () => {
    expect(HITL_REQUIRED.has('email.send')).toBe(true);
  });

  it('allows read-only actions', () => {
    expect(HITL_REQUIRED.has('gmail.list')).toBe(false);
  });

  it('routes a HITL action through the consent gate', async () => {
    // FIVE required positional params — all of them, in order:
    //   (consent, audit, connectors, delegation | undefined, egressSink)
    const exec = new ToolExecutor(consent, audit, connectors, undefined, NULL_EGRESS_SINK);
    const result = await exec.gate({ type: 'email.send', payload: {} });
    // gate() returns "proceed" on approval, or an ActionResult on rejection
    expect(consent.requestApproval).toHaveBeenCalled();
  });
});
```

**The 4th and 5th params are required, not optional.** `delegation` takes an explicit `undefined` when there is none, and `egressSink` became required in #1038 (invariant `I29`) — a test that omits it does not compile. Use `NULL_EGRESS_SINK` (the *named* "this executor performs no egress" sink) when the test is not asserting on ledger rows, and a capturing fake when it is; an omitted optional would have been indistinguishable from forgetting to wire one, which is exactly why the parameter is positional and mandatory. Real call sites to copy: `packages/gateway/src/engine/audit-payload-safety.test.ts:55` and `engine.test.ts:136`.

The audit-before-dispatch ordering is enforced inside `gate()`; see `executor-delegation.test.ts` for the full `ToolExecutor` wiring (consent/audit/connector dependency injection).

### IPC Method (unit)

Mock the Gateway internals; test request/response serialisation and notification emission:

```ts
// packages/gateway/src/ipc/engine-ask-stream.test.ts
it('emits streamToken notifications then streamDone', async () => {
  const { notifications } = setupMockIpcSession();
  mockLlmRouter.setTokens(['hello', ' world']);

  const { streamId } = await ipc.call('engine.askStream', { prompt: 'hi' });

  const tokens = notifications.filter(n => n.method === 'engine.streamToken');
  const done   = notifications.find(n => n.method === 'engine.streamDone');

  expect(tokens).toHaveLength(2);
  expect(tokens.every(t => t.params.streamId === streamId)).toBe(true);
  expect(done.params.streamId).toBe(streamId);
});
```

### Tauri UI `ALLOWED_METHODS` (unit — Vitest)

```ts
// packages/ui/test/ipc/client.test.ts
it('rejects vault.get from the frontend', async () => {
  const result = await invoke('rpc_call', { method: 'vault.get', params: { key: 'x' } });
  expect(result.error.code).toBe(-32000); // ERR_METHOD_NOT_ALLOWED
});

it('allows connector.listStatus', async () => {
  mockGateway.connector.listStatus.mockResolvedValue([]);
  const result = await invoke('rpc_call', { method: 'connector.listStatus', params: {} });
  expect(result.error).toBeUndefined();
});
```

### Vault (unit — use MockVault)

`MockVault` is a gateway-internal helper at `packages/gateway/src/vault/mock.ts` (an in-memory `NimbusVault` — it never touches DPAPI/Keychain/libsecret). Import it via a relative path; it is **not** exported from `@nimbus-dev/sdk/testing`:

```ts
import { MockVault } from '../../vault/mock.ts'; // relative to packages/gateway/src/
// or: import { createMockVault } from '../../vault/mock.ts';

const vault = new MockVault();
await vault.set('github.pat', 'ghp_test');
expect(await vault.get('github.pat')).toBe('ghp_test');
```

### Integration test with fresh DB

```ts
import { mkdtemp } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { Database } from 'bun:sqlite';
import { LocalIndex } from '../../src/index/local-index.ts';

let tmpDir: string;
let db: Database;

beforeEach(async () => {
  tmpDir = await mkdtemp(join(tmpdir(), 'nimbus-test-'));
  db = new Database(join(tmpDir, 'nimbus.db'));
  LocalIndex.ensureSchema(db); // runs every INDEXED_SCHEMA_STEPS migration up to CURRENT_SCHEMA_VERSION
});

afterEach(() => {
  db.close();
  // tmpDir cleaned up by OS on reboot; or use rmSync if you need immediate cleanup
});
```

### HITL write actions (E2E scenario)

The canonical pattern for verifying HITL cannot be bypassed is
`packages/gateway/test/e2e/scenarios/hitl-write-ops.test.ts`. For every write action type it
asserts, in four `describe` blocks: the type is in the frozen `HITL_REQUIRED` set; an **approved**
action requests consent exactly once and then dispatches exactly once; a **rejected** action
requests consent once and never dispatches; and a read-only action bypasses the consent gate. Copy
its fake consent / audit / connector harness rather than inventing one. (An older example here
called an `agent.getSubTaskPlan` method; no such IPC method exists.)

### Connector sync (integration)

```ts
it('transitions to rate_limited on 429', async () => {
  mockMcpServer.respondWith(429);
  await scheduler.runOnce('github');
  const state = await db.get('SELECT health FROM sync_state WHERE service = ?', 'github');
  expect(state.health).toBe('rate_limited');
});
```

### UI Component (Vitest + Testing Library)

```tsx
// packages/ui/test/components/hitl/HitlPopupPage.test.tsx (abridged)
import { render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }));          // never a real bridge
vi.mock('../../../src/ipc/client', () => ({ createIpcClient: () => ({ consentRespond: vi.fn() }) }));
const storeState = { pending: [] as Array<{ requestId: string; prompt: string; receivedAtMs: number }>, resolve: vi.fn() };
vi.mock('../../../src/store', () => ({ useNimbusStore: (sel: (s: typeof storeState) => unknown) => sel(storeState) }));

import { HitlPopupPage } from '../../../src/components/hitl/HitlPopupPage';

describe('HitlPopupPage', () => {
  it('renders the head-of-queue prompt', () => {
    storeState.pending = [{ requestId: 'r1', prompt: 'Send message?', receivedAtMs: Date.now() }];
    render(<HitlPopupPage />);
    expect(screen.getByRole('heading', { name: /Send message\?/ })).toBeInTheDocument();
  });
});
```

---

## Security-Specific Tests (required for HITL and Vault changes)

Every PR touching `executor.ts` or vault code must include tests for:

| Scenario | What to assert |
|---|---|
| HITL gate fires before connector dispatch | Audit log `append` call order < connector `dispatch` call order |
| HITL gate is not bypassable via config | Setting `hitlRequired = false` in config has no effect on the frozen set |
| No credential in IPC response | Vault `get` response never appears in any IPC `result` payload |
| No credential in logs | Logger output does not contain the literal token value |
| Audit log written on rejection | Rejected actions still appear in the audit log with `hitl_status = 'rejected'` |

---

## Running Tests

```bash
# Unit + integration (Gateway and CLI)
bun test

# With coverage
bun test --coverage

# UI components only
cd packages/ui && bunx vitest run

# UI with coverage
cd packages/ui && bunx vitest run --coverage

# Specific test file
bun test packages/gateway/src/engine/executor.test.ts

# E2E desktop (needs a built app: `bun run desktop:stage -- --dev`, then `bunx tauri build` in
# packages/ui; skipped without one, except when CI=true, where it fails).
# There is NO test:e2e:desktop script; CI runs the directory directly.
bun test packages/ui/test/e2e/

# Query latency benchmark (strict mode) — the only opt-in benchmark env var
# that exists. Read in packages/gateway/test/benchmark/item-query-latency.test.ts.
NIMBUS_RUN_QUERY_BENCH=1 bun test
```

---

## CI Test Matrix

| Trigger | Jobs |
|---|---|
| PR opened/updated | `pr-quality` on Ubuntu: lint (Biome), typecheck, unit + integration tests, `bun audit` — **plus** `pr-quality-cross-platform`: one `macos-15` leg and one `windows-2025` leg, each running the same whole-repo `bun test packages/gateway packages/cli scripts` as the push matrix, in one process |
| Push to `main` / `develop` | Full 3-platform matrix: `windows-2025`, `macos-15`, `ubuntu-24.04` |
| Push to `main` changing `packages/ui/`, and nightly | E2E Desktop (build the app, check the bundle) on all three platforms — not on release tags; on a PR only with the `ci:e2e-desktop` label and changes under `packages/ui/` |

The PR cross-platform legs carry **no coverage and no packaging** — both are Ubuntu-only by design
(the coverage floor is CI-Linux-authoritative; packaging is a separate job). They **do** carry
integration and e2e: `bun test packages/gateway` recurses into every subdirectory, `test/integration/`
and `test/e2e/` included, and `bunfig.toml` configures no path exclusions. So a regression confined
to `test/e2e/` is a PR-time discovery now, not a post-merge one — that changed on 2026-08-23.

**Ten required status checks gate the merge**, and only one is an aggregator: `PR quality — required gates`,
an `if: always()` job over every other PR-quality job; the other nine come from the Security, CodeQL
and CLA workflows. The ruleset also requires every review thread to be resolved, and it carries a
`code_quality` rule at severity `all` (GitHub Code Quality). No Code Quality run has appeared on a recent
PR's checks, so what that rule gates in practice is unverified. See the `nimbus-preflight` skill §
_Merging_ — the ruleset's org-admin bypass is silent, so merging before the checks report is the single
largest source of red `main`.

Security scans run on every PR: `bun audit`, `trivy`, CodeQL. HIGH/CRITICAL findings block the merge,
except an npm advisory with no fix that holds an open, dated row in
`scripts/structure-audit/accepted-advisories.ts` (`docs/security-hardening.md` § Accepting an
advisory that has no fix).
