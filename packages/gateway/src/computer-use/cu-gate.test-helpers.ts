// The shared harness for the computer-use gate tests: lane stubs, an in-memory index and a
// `deps()` builder. Split out of `cu-gate.test.ts` so a second file can drive the same gate.
import { Database } from "bun:sqlite";
import { DEFAULT_NIMBUS_COMPUTER_USE_TOML } from "../config/nimbus-toml.ts";
import { runIndexedSchemaMigrations } from "../index/migrations/runner.ts";
import { ensureFullSqlite } from "../platform/sqlite-runtime.ts";
import {
  type CuBrowserSeams,
  type CuGateDeps,
  type CuTerminalSeams,
  openSession,
} from "./cu-gate.ts";
import type { BrowserLane, ObservedNode, TerminalLane } from "./cu-types.ts";

export interface Spy {
  approvals: number;
  actuations: number;
  /** Incremented every time a lane's `close()` is called (fix round 1, I-4). */
  closes: number;
}

export interface LaneStubOptions {
  /** `lane.observe()` throws instead of returning a node (C-1: the classification stage). */
  throwOnObserve?: boolean;
  /** EVERY `lane.domSnapshot()` call throws (C-1: the pre-actuation observation stage). */
  throwOnDomSnapshot?: boolean;
  /** Only the SECOND `lane.domSnapshot()` call throws — the reviewer's headline scenario: the
   * actuation itself (e.g. a click) already happened on the host, and only the POST snapshot,
   * reading a CDP execution context the click's own navigation just destroyed, fails. */
  throwOnDomSnapshotAfter?: boolean;
  /** `click`/`type`/`navigate`/`screenshot` all throw instead of actuating (C-1: the actuation stage). */
  throwOnPerformActuation?: boolean;
  /** Drives `lane.isAlive()`. Defaults to "always alive". */
  alive?: () => boolean;
  /** Awaited inside `observe()`, so a test can interleave a close (or a second action) mid-flight. */
  observeGate?: () => Promise<void>;
  /** Called on entry to, and exit from, every actuation — records interleaving. */
  trace?: (event: string) => void;
}

/**
 * A `BrowserLane`-shaped stub. `click`/`type`/`navigate` each record an actuation; `observe`
 * always returns a node that IS a submit control (so `#submit` classifies as `actuating` in every
 * test that uses it) — `currentOrigin` matches the one origin every test approves.
 *
 * NOTE: this stub is written against the CURRENT `ObservedNode` contract (post Task 5+6 fix
 * round), which added `inForm`/`hrefScheme`/`hrefOrigin` as required fields after the plan's
 * original brief text was written (see the plan ledger's R21). The plan's own verbatim snippet
 * for this stub predates that fix round and would fail to typecheck against today's
 * `ObservedNode` — filled in here with safe, inert defaults for the three added fields.
 */
export function laneStub(spy: Spy, opts: LaneStubOptions = {}): BrowserLane {
  const node: ObservedNode = {
    tagName: "BUTTON",
    type: null,
    inFormWithPassword: false,
    inForm: false,
    isSubmitControl: true,
    hrefScheme: null,
    hrefOrigin: null,
    accessibleName: "Submit",
  };
  let domSnapshotCalls = 0;
  return {
    observe: async () => {
      if (opts.throwOnObserve) throw new Error("driver: observe() failed");
      if (opts.observeGate !== undefined) await opts.observeGate();
      return node;
    },
    currentOrigin: () => "https://example.com",
    click: async () => {
      opts.trace?.("click:start");
      if (opts.throwOnPerformActuation) throw new Error("driver: click() failed");
      await Bun.sleep(1);
      spy.actuations += 1;
      opts.trace?.("click:end");
    },
    type: async () => {
      if (opts.throwOnPerformActuation) throw new Error("driver: type() failed");
      spy.actuations += 1;
    },
    navigate: async () => {
      if (opts.throwOnPerformActuation) throw new Error("driver: navigate() failed");
      spy.actuations += 1;
    },
    readText: async () => "page text",
    domSnapshot: async () => {
      domSnapshotCalls += 1;
      if (opts.throwOnDomSnapshot) {
        throw new Error("driver: domSnapshot() failed");
      }
      opts.trace?.(domSnapshotCalls % 2 === 1 ? "dom_before" : "dom_after");
      if (opts.throwOnDomSnapshotAfter && domSnapshotCalls === 2) {
        throw new Error(
          "driver: execution context was destroyed, most likely because of a navigation",
        );
      }
      return "<html></html>";
    },
    screenshot: async () => {
      if (opts.throwOnPerformActuation) throw new Error("driver: screenshot() failed");
      return new Uint8Array([1, 2, 3]);
    },
    isAlive: () => opts.alive?.() ?? true,
    close: async () => {
      spy.closes += 1;
    },
  };
}

export function makeTestDb(): Database {
  ensureFullSqlite();
  const db = new Database(":memory:");
  runIndexedSchemaMigrations(db, 57);
  return db;
}

/**
 * Overrides accepted by {@link deps}.
 *
 * The BROWSER seams are accepted FLAT (`assertLaunchable`, `openLane`, …) even though
 * `CuGateDeps` nests them under `lanes.browser`, and that is deliberate rather than lazy: every
 * one of this file's ~10 override sites predates the second lane and overrides exactly one seam.
 * Spreading them here keeps those sites reading as "this test differs in one thing", which is what
 * makes a fixture legible; requiring each to spell out a full nested `lanes` object would bury the
 * one differing line in boilerplate and would make the diff for adding a lane touch every test that
 * has nothing to do with it.
 */
export type DepsOverride = Partial<Omit<CuGateDeps, "lanes">> &
  Partial<CuBrowserSeams> & { readonly lanes?: Partial<CuGateDeps["lanes"]> };

/**
 * A terminal lane that records what actually reached the shell.
 *
 * `writes` is the assertion surface for the whole lane: the buffering rules are only real if a
 * sequence of writes with no submit leaves this array EMPTY, and asserting a call count is what
 * catches a buffering path that silently became a write path.
 */
export interface TerminalStub extends TerminalLane {
  writes: string[];
}

export function terminalLaneStub(
  spy: Spy,
  opts: { alive?: () => boolean; throwOnWrite?: boolean } = {},
): TerminalStub {
  const writes: string[] = [];
  return {
    writes,
    write: async (bytes: string) => {
      spy.actuations += 1;
      if (opts.throwOnWrite === true) throw new Error("shell write failed");
      writes.push(bytes);
      return { output: `out:${bytes}`, settled: "quiet" as const, truncated: false };
    },
    isAlive: opts.alive ?? (() => true),
    close: async () => {
      spy.closes += 1;
    },
  };
}

export function deps(
  over: DepsOverride = {},
  spy: Spy = { approvals: 0, actuations: 0, closes: 0 },
  laneOpts: LaneStubOptions = {},
): { deps: CuGateDeps; db: Database; spy: Spy } {
  const db = makeTestDb();
  const { buildLaunchPolicy, assertLaunchable, resolveBrowserPath, openLane, lanes, ...rest } =
    over;
  const browser: CuBrowserSeams = {
    buildLaunchPolicy: ({ profileDir }) => ({
      profileDir: profileDir === "" ? "/fake/profile" : profileDir,
      argv: ["--headless=new", "--remote-debugging-port=0", "--user-data-dir=/fake/profile"],
    }),
    assertLaunchable: () => null,
    // Injected seams, so these tests run with no browser installed — and so `cu-gate.ts` never
    // imports the driver, which is what keeps it clear of D26(b).
    resolveBrowserPath: () => "/fake/chrome",
    openLane: async () => laneStub(spy, laneOpts),
    ...(buildLaunchPolicy === undefined ? {} : { buildLaunchPolicy }),
    ...(assertLaunchable === undefined ? {} : { assertLaunchable }),
    ...(resolveBrowserPath === undefined ? {} : { resolveBrowserPath }),
    ...(openLane === undefined ? {} : { openLane }),
    ...(lanes?.browser ?? {}),
  };
  const terminal: CuTerminalSeams = {
    defaultShellId: "sh",
    resolveShellPath: () => ({
      status: "ok",
      shellPath: "/fake/sh",
      argv: ["-s"],
      envOverlay: {},
    }),
    buildLaunchPolicy: ({ sessionId, shellId, shellPath, cwd }) => ({
      shellId,
      shellPath,
      argv: ["-s"],
      cwd,
      envOverlay: {},
      policy: {
        id: `cu-terminal-${sessionId}`,
        permissions: { network: [], filesystem: { read: [cwd], write: [cwd] } },
      },
    }),
    assertLaunchable: () => null,
    openLane: async () => terminalLaneStub(spy),
    ...(lanes?.terminal ?? {}),
  };
  const full: CuGateDeps = {
    config: { ...DEFAULT_NIMBUS_COMPUTER_USE_TOML, enabled: true, allowedLanes: ["browser"] },
    enforced: { capabilitiesDisabled: new Set<string>() },
    requestApproval: async () => {
      spy.approvals += 1;
      return true;
    },
    lanes: { browser, terminal },
    db,
    now: () => 1000,
    newId: () => "id-1",
    ...rest,
  };
  return { deps: full, db, spy };
}

export async function openDefault(d: CuGateDeps): Promise<string> {
  const sess = await openSession(
    { lane: "browser", navigateOrigins: ["https://example.com"], scriptOrigins: [] },
    d,
  );
  if (sess.status !== "open") throw new Error(`expected an open session, got ${sess.status}`);
  return sess.sessionId;
}
